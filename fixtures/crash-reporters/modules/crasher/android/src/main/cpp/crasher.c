#include <jni.h>
#include <stdlib.h>

JNIEXPORT void JNICALL
Java_expo_modules_crasher_Native_segv(JNIEnv *env, jclass cls) {
  volatile int *p = (volatile int *)0x10;
  *p = 1;
}

JNIEXPORT void JNICALL
Java_expo_modules_crasher_Native_abortNow(JNIEnv *env, jclass cls) {
  abort();
}
