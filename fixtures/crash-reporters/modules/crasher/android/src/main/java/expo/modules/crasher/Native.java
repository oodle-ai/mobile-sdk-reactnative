package expo.modules.crasher;

public final class Native {
  static { System.loadLibrary("crasher"); }
  public static native void segv();
  public static native void abortNow();
}
