//go:build darwin

// Objective-C half of camera_darwin.go: cgo compiles .m files with the
// Objective-C compiler, while the Go preamble only sees plain C prototypes.

#import <AVFoundation/AVFoundation.h>
#import <stdbool.h>

int s3siCameraAuthorizationStatus(void) {
  // AVAuthorizationStatus: notDetermined=0, restricted=1, denied=2,
  // authorized=3.
  return (int)[AVCaptureDevice authorizationStatusForMediaType:AVMediaTypeVideo];
}

bool s3siRequestCameraAccess(void) {
  // The completion handler runs on an arbitrary queue; wait here rather than
  // on the macOS main run loop so the system prompt stays responsive. The
  // 30 s cap keeps a dismissed prompt from hanging Start forever.
  __block bool granted = false;
  dispatch_semaphore_t done = dispatch_semaphore_create(0);
  [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo
      completionHandler:^(BOOL ok) {
        granted = ok;
        dispatch_semaphore_signal(done);
      }];
  dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 30ull * NSEC_PER_SEC));
  return granted;
}
