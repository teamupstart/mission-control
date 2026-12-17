#import "AVAudioTapSafe.h"

NSErrorDomain const MCAVAudioTapErrorDomain = @"com.missioncontrol.voice-listener.audio-tap";
NSErrorUserInfoKey const MCAVAudioTapExceptionNameKey = @"MCAVAudioTapExceptionName";
NSErrorUserInfoKey const MCAVAudioTapExceptionReasonKey = @"MCAVAudioTapExceptionReason";

static NSError *MCAVAudioTapErrorFromException(NSException *exception) {
    NSMutableDictionary<NSErrorUserInfoKey, id> *userInfo = [NSMutableDictionary dictionary];
    NSString *name = exception.name ?: @"NSException";
    userInfo[MCAVAudioTapExceptionNameKey] = name;
    if (exception.reason != nil) {
        userInfo[MCAVAudioTapExceptionReasonKey] = exception.reason;
        userInfo[NSLocalizedDescriptionKey] = exception.reason;
    } else {
        userInfo[NSLocalizedDescriptionKey] = name;
    }
    return [NSError errorWithDomain:MCAVAudioTapErrorDomain
                               code:MCAVAudioTapErrorCodeException
                           userInfo:userInfo];
}

BOOL MCInstallAudioNodeTap(
    AVAudioNode *node,
    AVAudioNodeBus bus,
    AVAudioFrameCount bufferSize,
    AVAudioFormat * _Nullable format,
    AVAudioNodeTapBlock tapBlock,
    NSError * _Nullable * _Nullable error
) {
    @try {
        [node installTapOnBus:bus bufferSize:bufferSize format:format block:tapBlock];
        return YES;
    } @catch (NSException *exception) {
        if (error != NULL) {
            *error = MCAVAudioTapErrorFromException(exception);
        }
        return NO;
    }
}

BOOL MCRemoveAudioNodeTap(
    AVAudioNode *node,
    AVAudioNodeBus bus,
    NSError * _Nullable * _Nullable error
) {
    @try {
        [node removeTapOnBus:bus];
        return YES;
    } @catch (NSException *exception) {
        if (error != NULL) {
            *error = MCAVAudioTapErrorFromException(exception);
        }
        return NO;
    }
}
