// All AppKit and Core Animation work runs in Tauri's with_webview callback.
// The underlay never handles input. Selection, links and notes stay in WebKit.
#import <AppKit/AppKit.h>
#import <IOSurface/IOSurface.h>
#import <QuartzCore/QuartzCore.h>
#import <objc/runtime.h>

typedef struct { double left, top, width, height; } Box;
typedef struct { Box rect; uint32_t number, pixels; } PageFrame;

@interface LumoraPageLayer : CALayer
@property(nonatomic) uint32_t requested;
@property(nonatomic) uint32_t displayed;
@property(nonatomic) BOOL wasVisible;
@end
@implementation LumoraPageLayer
@end

@interface LumoraUnderlay : NSView
@property(nonatomic) uint64_t owner;
@property(nonatomic) uint64_t revision;
@property(nonatomic, strong) NSMutableDictionary<NSNumber *, LumoraPageLayer *> *pages;
@property(nonatomic, strong) NSMutableArray<LumoraPageLayer *> *recent;
@end

@implementation LumoraUnderlay
- (NSView *)hitTest:(NSPoint)point { return nil; }
- (BOOL)isFlipped { return NO; }
- (instancetype)initWithFrame:(NSRect)rect {
    if ((self = [super initWithFrame:rect])) {
        self.wantsLayer = YES;
        self.layer.masksToBounds = YES;
        self.layer.backgroundColor = [NSColor colorWithSRGBRed:236/255.0 green:239/255.0 blue:242/255.0 alpha:1].CGColor;
        _pages = [NSMutableDictionary dictionary];
        _recent = [NSMutableArray array];
    }
    return self;
}

- (void)reset {
    for (CALayer *page in _pages.allValues) [page removeFromSuperlayer];
    [_pages removeAllObjects];
    [_recent removeAllObjects];
    self.hidden = YES;
}

- (void)retire:(NSNumber *)key {
    LumoraPageLayer *layer = _pages[key];
    [layer removeFromSuperlayer];
    [_pages removeObjectForKey:key];
    if (!layer.wasVisible || !layer.contents) return;
    [_recent addObject:layer];
    NSUInteger bytes = 0;
    for (NSUInteger i = _recent.count; i > 0; i--) {
        bytes += IOSurfaceGetAllocSize((__bridge IOSurfaceRef)_recent[i - 1].contents);
        if (bytes > 64 * 1024 * 1024) {
            [_recent removeObjectsInRange:NSMakeRange(0, i)];
            break;
        }
    }
    if (_recent.count > 3) [_recent removeObjectAtIndex:0];
}

- (LumoraPageLayer *)layerForNumber:(NSNumber *)key {
    LumoraPageLayer *layer = _pages[key];
    if (!layer) {
        NSUInteger i = [_recent indexOfObjectPassingTest:^BOOL(LumoraPageLayer *item, NSUInteger idx, BOOL *stop) {
            (void)idx;
            (void)stop;
            return [item.name isEqualToString:key.stringValue];
        }];
        if (i != NSNotFound) {
            layer = _recent[i];
            [_recent removeObjectAtIndex:i];
        } else {
            layer = [LumoraPageLayer layer];
            layer.name = key.stringValue;
            layer.backgroundColor = NSColor.whiteColor.CGColor;
            layer.contentsGravity = kCAGravityResize;
            layer.magnificationFilter = kCAFilterLinear;
        }
        _pages[key] = layer;
        [self.layer addSublayer:layer];
    }
    return layer;
}
@end

static char underlayKey;

// WKWebView may extend under the title bar, while window.innerHeight
// excludes that inset. Keep CSS pixels square and anchor at the bottom.
double lumora_pdfkit_clip_origin(double frameHeight, double innerHeight,
                                 double scale, Box clip, bool flipped) {
    CGFloat bottom = (innerHeight - clip.top - clip.height) * scale;
    return flipped ? frameHeight - bottom - clip.height * scale : bottom;
}

// The return mask is indexed by the submitted page array. A set bit means
// that the exact image is installed, including a hit in the recent-page cache.
int64_t lumora_pdfkit_layout(const void *ptr, uint64_t owner, uint64_t revision,
                              double innerWidth, double innerHeight, Box clip,
                              const PageFrame *pages, size_t count, bool detach) {
    NSView *web = (__bridge NSView *)ptr;
    if (!NSThread.isMainThread || !web.superview || count > 32) return -1;
    LumoraUnderlay *host = objc_getAssociatedObject(web, &underlayKey);
    if (host && (owner < host.owner || (owner == host.owner && revision <= host.revision))) return -2;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    @try {
        if (!host) {
            host = [[LumoraUnderlay alloc] initWithFrame:NSZeroRect];
            objc_setAssociatedObject(web, &underlayKey, host, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
        }
        if (owner != host.owner || detach) [host reset];
        host.owner = owner;
        host.revision = revision;
        if (detach) {
            [host removeFromSuperview];
            return 0;
        }
        NSView *parent = web.superview;
        if (host.superview != parent) [parent addSubview:host positioned:NSWindowBelow relativeTo:web];
        NSRect frame = web.frame;
        CGFloat scale = frame.size.width / innerWidth;
        if (scale <= 0 || frame.size.height <= 0) return -1;
        CGFloat origin = lumora_pdfkit_clip_origin(frame.size.height, innerHeight, scale, clip, parent.isFlipped);
        host.frame = NSMakeRect(frame.origin.x + clip.left * scale, frame.origin.y + origin,
                                clip.width * scale, clip.height * scale);
        host.hidden = count == 0;
        NSMutableSet *keep = [NSMutableSet setWithCapacity:count];
        int64_t mask = 0;
        for (size_t i = 0; i < count; i++) {
            NSNumber *key = @(pages[i].number);
            [keep addObject:key];
            LumoraPageLayer *page = [host layerForNumber:key];
            Box r = pages[i].rect;
            page.requested = pages[i].pixels;
            page.frame = CGRectMake((r.left - clip.left) * scale, (clip.height - (r.top - clip.top) - r.height) * scale,
                                    r.width * scale, r.height * scale);
            if (CGRectIntersectsRect(host.bounds, page.frame)) page.wasVisible = YES;
            if (page.displayed == page.requested && page.contents) mask |= (int64_t)1 << i;
        }
        for (NSNumber *key in host.pages.allKeys) {
            if (![keep containsObject:key]) [host retire:key];
        }
        return mask;
    } @catch (NSException *exception) {
        [host reset];
        return -1;
    } @finally {
        [CATransaction commit];
    }
}

bool lumora_pdfkit_present(const void *ptr, uint64_t owner, uint32_t number, IOSurfaceRef image) {
    if (!NSThread.isMainThread || !image) return false;
    NSView *web = (__bridge NSView *)ptr;
    LumoraUnderlay *host = objc_getAssociatedObject(web, &underlayKey);
    LumoraPageLayer *layer = host.pages[@(number)];
    // A late result may never replace another document's page or a newer zoom.
    if (host.owner != owner || !layer || layer.requested != IOSurfaceGetWidth(image)) return false;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    @try {
        layer.contents = (__bridge id)image;
        layer.displayed = layer.requested;
        return true;
    } @catch (NSException *exception) {
        return false;
    } @finally {
        [CATransaction commit];
    }
}
