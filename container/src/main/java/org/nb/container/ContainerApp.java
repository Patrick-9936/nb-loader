package org.nb.container;

import android.app.Application;
import android.content.Context;
import android.os.Build;
import top.niunaijun.blackbox.BlackBoxCore;
import top.niunaijun.blackbox.app.configuration.AppLifecycleCallback;
import top.niunaijun.blackbox.app.configuration.ClientConfiguration;

public final class ContainerApp extends Application {
    /**
     * Mod payloads live here, outside the APK, so they can be replaced with a file
     * copy while the installed container stays untouched.
     */
    public static final String MOD_DIR = "/sdcard/Android/data/org.nb.container/files";
    private static final String GADGET = MOD_DIR + "/libgadget.so";
    private static final String AGENT = MOD_DIR + "/agent.js";

    private Throwable initError;
    private boolean unsupported;

    @Override protected void attachBaseContext(Context context) {
        super.attachBaseContext(context);
        // The engine uses the native ARM64 runtime, not the x86 emulator's ARM translator.
        unsupported = Build.SUPPORTED_ABIS.length == 0 || !"arm64-v8a".equals(Build.SUPPORTED_ABIS[0]);
        if (unsupported) return;
        String host = context.getPackageName();
        try {
            BlackBoxCore.get().doAttachBaseContext(context, new ClientConfiguration() {
                @Override public String getHostPackageName() { return host; }
                @Override public boolean isEnableDaemonService() { return false; }
                @Override public boolean isEnableLauncherActivity() { return false; }
            });
        } catch (RuntimeException | LinkageError e) {
            initError = e;
        }
    }

    @Override public void onCreate() {
        super.onCreate();
        if (unsupported || initError != null) return;
        try {
            BlackBoxCore.get().doCreate();
            BlackBoxCore.get().addAppLifecycleCallback(new AppLifecycleCallback() {
                @Override public void beforeCreateApplication(String packageName, String processName,
                                                              Context context, int userId) {
                    if (!BuildConfig.GUEST.equals(packageName)) return;
                    loadGadget();
                }
            });
        } catch (RuntimeException | LinkageError e) {
            initError = e;
        }
    }

    /** Loads the script runtime from external storage, falling back to a bundled copy. */
    private void loadGadget() {
        if (new java.io.File(GADGET).isFile()) {
            try {
                System.load(GADGET);
                android.util.Log.i("nbmod", "gadget loaded from " + GADGET);
                return;
            } catch (Throwable error) {
                android.util.Log.e("nbmod", "gadget from disk failed: " + error);
            }
        }
        try {
            System.loadLibrary("gadget");
            android.util.Log.i("nbmod", "gadget loaded from apk");
        } catch (Throwable error) {
            android.util.Log.e("nbmod", "gadget unavailable: " + error);
        }
    }

    /** Reports what the external payload looks like, so a stale copy is obvious. */
    static String describePayload() {
        java.io.File gadget = new java.io.File(GADGET);
        java.io.File agent = new java.io.File(AGENT);
        return (gadget.isFile() ? "gadget " + gadget.length() : "no gadget")
                + ", " + (agent.isFile() ? "agent " + agent.length() : "no agent");
    }

    Throwable initError() { return initError; }
    boolean isUnsupported() { return unsupported; }
}