// PDFKit is used off the UI thread. WKWebView retains ownership of gestures,
// selection, overlays and navigation. No PDFView or NSImage is created here.
#import <PDFKit/PDFKit.h>
#import <IOSurface/IOSurface.h>
#import <sys/clonefile.h>

@interface LumoraPDF : NSObject
@property(nonatomic, strong) NSData *source;
@property(nonatomic, strong) NSURL *snapshot;
@property(nonatomic, strong) NSCache<NSNumber *, NSString *> *pageStrings;
@property(nonatomic, strong) PDFDocument *document;
@property(nonatomic, strong) PDFDocument *textDocument;
@property(nonatomic, strong) NSData *metadata;
@property(nonatomic) NSUInteger readers;
@property(nonatomic) NSUInteger pageCount;
@end
@implementation LumoraPDF
- (PDFDocument *)newDocument {
    return self.snapshot ? [[PDFDocument alloc] initWithURL:self.snapshot]
                         : [[PDFDocument alloc] initWithData:self.source];
}
- (void)dealloc {
    if (_snapshot) [NSFileManager.defaultManager removeItemAtURL:_snapshot error:nil];
}
@end

// The transformed crop box is the same coordinate system drawWithBox uses.
// Convert once more to the top-left origin used by Lumora's normalized rects.
typedef struct {
    CGSize size;
    CGAffineTransform transform;
} Geometry;

static Geometry geometry(PDFPage *page) {
    CGAffineTransform transform = [page transformForBox:kPDFDisplayBoxCropBox];
    CGRect bounds = CGRectApplyAffineTransform([page boundsForBox:kPDFDisplayBoxCropBox], transform);
    transform.tx -= bounds.origin.x;
    transform.ty -= bounds.origin.y;
    return (Geometry){ bounds.size, transform };
}

static CGRect displayRect(Geometry g, CGRect box) {
    CGRect result = CGRectApplyAffineTransform(box, g.transform);
    result.origin.y = g.size.height - CGRectGetMaxY(result);
    return CGRectIntersection((CGRect){ CGPointZero, g.size }, result);
}

static NSDictionary *linkTarget(PDFDocument *document, PDFAnnotation *link) {
    PDFAction *action = link.action;
    if ([action isKindOfClass:PDFActionURL.class]) {
        NSURL *url = ((PDFActionURL *)action).URL;
        NSString *scheme = url.scheme.lowercaseString;
        if (([scheme isEqualToString:@"https"] || [scheme isEqualToString:@"http"]) && url.host.length) {
            return @{ @"kind": @"external", @"url": url.absoluteString };
        }
    }
    if (![action isKindOfClass:PDFActionGoTo.class]) return nil;
    PDFDestination *dest = ((PDFActionGoTo *)action).destination;
    PDFPage *target = dest.page;
    if (!target || target.document != document) return nil;
    NSUInteger index = [document indexForPage:target];
    if (index >= document.pageCount) return nil;
    NSMutableDictionary *result = [@{ @"kind": @"internal", @"pageIndex": @(index) } mutableCopy];
    Geometry g = geometry(target);
    CGPoint point = dest.point;
    // PDFKit marks unspecified coordinates with kPDFDestinationUnspecifiedValue.
    if ((g.transform.b == 0 || point.x != kPDFDestinationUnspecifiedValue) &&
        (g.transform.d == 0 || point.y != kPDFDestinationUnspecifiedValue)) {
        CGFloat y = CGPointApplyAffineTransform(point, g.transform).y;
        if (isfinite(y) && g.size.height > 0)
            result[@"top"] = @(fmin(1, fmax(0, 1 - y / g.size.height)));
    }
    return result;
}

// Read only the page tree here. Exact crop sizes keep restoration and
// mixed-orientation jumps stable. PDFPage and its annotations stay lazy.
static NSData *describe(PDFDocument *document) {
    NSUInteger count = document.pageCount;
    CGPDFDocumentRef ref = document.documentRef;
    if (!ref || document.isLocked || !count || count > 100000) return nil;
    NSMutableArray *pages = [NSMutableArray arrayWithCapacity:count];
    for (NSUInteger i = 1; i <= count; i++) @autoreleasepool {
        CGPDFPageRef page = CGPDFDocumentGetPage(ref, i);
        if (!page) return nil;
        CGRect crop = CGRectIntersection(CGPDFPageGetBoxRect(page, kCGPDFCropBox),
                                         CGPDFPageGetBoxRect(page, kCGPDFMediaBox));
        BOOL swap = CGPDFPageGetRotationAngle(page) % 180 != 0;
        CGFloat w = swap ? crop.size.height : crop.size.width;
        CGFloat h = swap ? crop.size.width : crop.size.height;
        if (!isfinite(w) || !isfinite(h) || w <= 0 || h <= 0) return nil;
        [pages addObject:@{ @"width": @(w), @"height": @(h) }];
    }
    return [NSJSONSerialization dataWithJSONObject:pages options:0 error:nil];
}

static NSData *linksForPage(PDFPage *page, Geometry g) {
    NSMutableArray *links = [NSMutableArray array];
    for (PDFAnnotation *annotation in page.annotations) {
        if (links.count >= 2000) break;
        if (!annotation.shouldDisplay) continue;
        NSDictionary *target = linkTarget(page.document, annotation);
        if (!target) continue;
        CGRect r = displayRect(g, annotation.bounds);
        if (CGRectIsEmpty(r)) continue;
        [links addObject:@{ @"x": @(r.origin.x / g.size.width), @"y": @(r.origin.y / g.size.height),
            @"width": @(r.size.width / g.size.width), @"height": @(r.size.height / g.size.height), @"target": target }];
    }
    return links.count ? [NSJSONSerialization dataWithJSONObject:links options:0 error:nil] : [NSData data];
}

// Both presentation paths use identical page geometry, clipping and colour.
static size_t pixelHeight(CGSize size, size_t width) {
    if (width < 256 || width > 8192 || !(size.width > 0)) return 0;
    double h = round(width * size.height / size.width);
    if (!isfinite(h) || h < 1 || h > 32768 || width * h > 17000000) return 0;
    return (size_t)h;
}

static BOOL draw(PDFPage *page, CGSize size, void *pixels, size_t width, size_t height,
                 size_t stride, CGBitmapInfo format, CGColorSpaceRef color) {
    CGContextRef context = CGBitmapContextCreate(pixels, width, height, 8, stride, color, format);
    if (!context) return NO;
    @try {
        CGContextSetRGBFillColor(context, 1, 1, 1, 1);
        CGContextFillRect(context, CGRectMake(0, 0, width, height));
        CGContextScaleCTM(context, width / size.width, height / size.height);
        [page drawWithBox:kPDFDisplayBoxCropBox toContext:context];
    } @finally {
        CGContextRelease(context);
    }
    return YES;
}

static NSData *render(PDFPage *page, NSUInteger width) {
    CGSize size = geometry(page).size;
    size_t height = pixelHeight(size, width);
    if (!height) return nil;
    NSMutableData *pixels = [NSMutableData dataWithLength:width * height * 4];
    CGColorSpaceRef color = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    @try {
        return draw(page, size, pixels.mutableBytes, width, height, width * 4,
                    kCGBitmapByteOrder32Big | kCGImageAlphaPremultipliedLast, color) ? pixels : nil;
    } @finally {
        CGColorSpaceRelease(color);
    }
}

// One immutable BGRA surface per render. Publish the unlocked surface
// directly to Core Animation, without a CGImage wrapper or a pixel copy.
static IOSurfaceRef renderSurface(PDFPage *page, size_t width) {
    CGSize size = geometry(page).size;
    size_t height = pixelHeight(size, width);
    if (!height) return NULL;
    size_t stride = IOSurfaceAlignProperty(kIOSurfaceBytesPerRow, width * 4);
    NSDictionary *properties = @{
        (__bridge NSString *)kIOSurfaceWidth: @(width),
        (__bridge NSString *)kIOSurfaceHeight: @(height),
        (__bridge NSString *)kIOSurfaceBytesPerElement: @4,
        (__bridge NSString *)kIOSurfacePixelFormat: @((uint32_t)'BGRA'),
        (__bridge NSString *)kIOSurfaceBytesPerRow: @(stride)
    };
    IOSurfaceRef surface = IOSurfaceCreate((__bridge CFDictionaryRef)properties);
    if (!surface) return NULL;
    if (IOSurfaceLock(surface, 0, NULL) != kIOReturnSuccess) {
        CFRelease(surface);
        return NULL;
    }
    void *base = IOSurfaceGetBaseAddress(surface);
    CGColorSpaceRef color = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGBitmapInfo format = kCGBitmapByteOrder32Little | kCGImageAlphaPremultipliedFirst;
    BOOL complete = NO;
    @try {
        CFPropertyListRef profile = CGColorSpaceCopyPropertyList(color);
        if (profile) {
            IOSurfaceSetValue(surface, kIOSurfaceColorSpace, profile);
            CFRelease(profile);
        }
        complete = base && draw(page, size, base, width, height, stride, format, color);
    } @finally {
        CGColorSpaceRelease(color);
        if (IOSurfaceUnlock(surface, 0, NULL) != kIOReturnSuccess) complete = NO;
        if (!complete) CFRelease(surface);
    }
    return complete ? surface : NULL;
}

// LPW1 is shared with the Poppler adapter (words.rs). Scalar fields are
// little endian on supported Macs. Append only the links on this page.
static NSData *words(PDFPage *page, NSString *text) {
    Geometry g = geometry(page);
    NSData *links = linksForPage(page, g);
    NSMutableData *output = [NSMutableData dataWithLength:12];
    NSCharacterSet *space = NSCharacterSet.whitespaceAndNewlineCharacterSet;
    uint32_t count = 0;
    for (NSUInteger i = 0; i < text.length && count < 5000;) {
        if ([space characterIsMember:[text characterAtIndex:i]]) { i++; continue; }
        NSUInteger start = i;
        while (i < text.length && ![space characterIsMember:[text characterAtIndex:i]]) i++;
        NSRange range = NSMakeRange(start, i - start);
        CGRect r = displayRect(g, [[page selectionForRange:range] boundsForPage:page]);
        if (CGRectIsEmpty(r)) continue;
        NSData *utf8 = [[text substringWithRange:range] dataUsingEncoding:NSUTF8StringEncoding];
        if (!utf8.length || utf8.length > UINT32_MAX) continue;
        float rect[] = { CGRectGetMinX(r), CGRectGetMinY(r), CGRectGetMaxX(r), CGRectGetMaxY(r) };
        uint32_t length = (uint32_t)utf8.length;
        [output appendBytes:rect length:sizeof(rect)];
        [output appendBytes:&length length:sizeof(length)];
        [output appendData:utf8];
        count++;
    }
    uint32_t header[] = { 0x3157504c, count, (uint32_t)links.length };
    [output replaceBytesInRange:NSMakeRange(0, sizeof(header)) withBytes:header];
    if (links) [output appendData:links];
    return output;
}

// Page selection and search serialize access to one text document. The
// drawing document never waits for a search. Bound PDFKit's parsed-page
// retention by releasing the text document between search chunks.
static NSString *pageString(LumoraPDF *session, NSUInteger index) {
    NSString *text = [session.pageStrings objectForKey:@(index)];
    if (!text) {
        if (!session.textDocument) session.textDocument = [session newDocument];
        PDFPage *page = [session.textDocument pageAtIndex:index];
        if (!page) return nil;
        text = page.string ?: @"";
        [session.pageStrings setObject:text forKey:@(index) cost:text.length * 2];
    }
    return text;
}

static NSData *searchBlock(LumoraPDF *session, NSUInteger first) {
    NSUInteger end = MIN(session.pageCount, first + 64);
    if (first >= end) return nil;
    NSMutableString *text = [NSMutableString string];
    for (NSUInteger i = first; i < end; i++) @autoreleasepool {
        @synchronized (session) {
            NSString *value = pageString(session, i);
            if (!value) return nil;
            if (i > first) [text appendString:@"\f"];
            [text appendString:[value stringByReplacingOccurrencesOfString:@"\f" withString:@" "]];
        }
    }
    @synchronized (session) { session.textDocument = nil; }
    return [text dataUsingEncoding:NSUTF8StringEncoding];
}

// Sessions are shared by immutable version. Never hold the registry lock while working
// on a document. Keep text extraction independent of visible raster work.
static NSMutableDictionary<NSString *, LumoraPDF *> *sessions;
void lumora_pdfkit_trim_text(void) {
    @autoreleasepool {
        NSArray *open;
        @synchronized (LumoraPDF.class) { open = sessions.allValues; }
        for (LumoraPDF *session in open) @synchronized (session) {
            [session.pageStrings removeAllObjects];
            session.textDocument = nil;
        }
    }
}

// Returns a retained image to the Rust worker. The main thread never waits
// for document access, even while a different tab is extracting its text.
IOSurfaceRef lumora_pdfkit_surface(const char *key, uint32_t number, uint32_t width) {
    @autoreleasepool {
        @try {
            LumoraPDF *session;
            @synchronized (LumoraPDF.class) { session = sessions[@(key)]; }
            if (!session || !number) return NULL;
            @synchronized (session.document) {
                PDFPage *page = [session.document pageAtIndex:number - 1];
                return page ? renderSurface(page, width) : NULL;
            }
        } @catch (NSException *error) {
            return NULL;
        }
    }
}

static NSData *request(NSString *key, NSString *operation, const uint8_t *input,
                       size_t length, uint32_t number, uint32_t width) {
    BOOL path = [operation isEqual:@"path"];
    BOOL opening = path || [operation isEqual:@"open"];
    LumoraPDF *session;
    @synchronized (LumoraPDF.class) {
        if (!sessions) sessions = [NSMutableDictionary dictionary];
        session = sessions[key];
        if ([operation isEqual:@"close"]) {
            if (session && --session.readers == 0) [sessions removeObjectForKey:key];
            return [NSData data];
        }
        if (session && opening) {
            session.readers++;
            return session.metadata;
        }
    }
    if (opening) {
        static dispatch_once_t once;
        dispatch_once(&once, ^{
            // The app can quit without React unmounting the open readers.
            atexit_b(^{
                @autoreleasepool {
                    @synchronized (LumoraPDF.class) { [sessions removeAllObjects]; }
                }
            });
        });
        LumoraPDF *fresh = [LumoraPDF new];
        if (path) {
            NSString *name = [[NSString alloc] initWithBytes:input length:length encoding:NSUTF8StringEncoding];
            if (!name.length) return nil;
            NSURL *original = [NSURL fileURLWithPath:name];
            NSString *temp = [NSTemporaryDirectory() stringByAppendingPathComponent:NSUUID.UUID.UUIDString];
            NSURL *snapshot = [NSURL fileURLWithPath:temp];
            // APFS clones are copy-on-write. A private file keeps all
            // readers consistent even when sync replaces the original.
            if (clonefile(original.fileSystemRepresentation, snapshot.fileSystemRepresentation, CLONE_NOFOLLOW) != 0 &&
                ![NSFileManager.defaultManager copyItemAtURL:original toURL:snapshot error:nil]) return nil;
            fresh.snapshot = snapshot;
        } else {
            fresh.source = [NSData dataWithBytes:input length:length];
        }
        fresh.pageStrings = [NSCache new];
        fresh.pageStrings.totalCostLimit = 2 * 1024 * 1024;
        fresh.pageStrings.countLimit = 128;
        fresh.document = [fresh newDocument];
        fresh.metadata = describe(fresh.document);
        fresh.pageCount = fresh.document.pageCount;
        if (!fresh.metadata) return nil;
        @synchronized (LumoraPDF.class) {
            session = sessions[key] ?: fresh;
            sessions[key] = session;
            session.readers++;
        }
        return session.metadata;
    }
    if (!session) return nil;
    if ([operation isEqual:@"search"]) return searchBlock(session, number);
    if (!number) return nil;
    if ([operation isEqual:@"text"]) {
        @synchronized (session) {
            if (!session.textDocument) session.textDocument = [session newDocument];
            PDFPage *page = [session.textDocument pageAtIndex:number - 1];
            return page ? words(page, pageString(session, number - 1)) : nil;
        }
    }
    if ([operation isEqual:@"render"]) {
        @synchronized (session.document) {
            PDFPage *page = [session.document pageAtIndex:number - 1];
            return page ? render(page, width) : nil;
        }
    }
    return nil;
}

// The caller copies the result before the autorelease pool drains. Never let
// an Objective-C exception from a malformed page unwind into Rust.
bool lumora_pdfkit(const char *session, const char *op, const uint8_t *input,
                   size_t length, uint32_t page, uint32_t width,
                   void (*receive)(void *, const uint8_t *, size_t), void *context) {
    @autoreleasepool {
        @try {
            NSData *data = request(@(session), @(op), input, length, page, width);
            if (!data) return false;
            if (data.length) receive(context, data.bytes, data.length);
            return true;
        } @catch (NSException *exception) {
            return false;
        }
    }
}
