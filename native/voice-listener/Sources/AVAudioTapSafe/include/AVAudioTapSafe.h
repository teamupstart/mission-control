#import <AVFoundation/AVFoundation.h>
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

extern NSErrorDomain const MCAVAudioTapErrorDomain;

typedef NS_ERROR_ENUM(MCAVAudioTapErrorDomain, MCAVAudioTapErrorCode) {
    MCAVAudioTapErrorCodeException = 1,
};

extern NSErrorUserInfoKey const MCAVAudioTapExceptionNameKey;
extern NSErrorUserInfoKey const MCAVAudioTapExceptionReasonKey;

/// Installs an audio tap on `node`, catching any Objective-C `NSException`
/// thrown by `-[AVAudioNode installTapOnBus:bufferSize:format:block:]`.
BOOL MCInstallAudioNodeTap(
    AVAudioNode *node,
    AVAudioNodeBus bus,
    AVAudioFrameCount bufferSize,
    AVAudioFormat * _Nullable format,
    AVAudioNodeTapBlock tapBlock,
    NSError * _Nullable * _Nullable error
);

/// Removes an audio tap on `node`, catching any Objective-C `NSException`
/// thrown by `-[AVAudioNode removeTapOnBus:]`.
BOOL MCRemoveAudioNodeTap(
    AVAudioNode *node,
    AVAudioNodeBus bus,
    NSError * _Nullable * _Nullable error
);

NS_ASSUME_NONNULL_END
