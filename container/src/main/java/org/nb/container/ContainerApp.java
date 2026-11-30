package org.nb.container;

import android.app.Application;
import android.content.Context;
import android.os.Build;
import top.niunaijun.blackbox.BlackBoxCore;
import top.niunaijun.blackbox.app.configuration.AppLifecycleCallback;
import top.niunaijun.blackbox.app.configuration.ClientConfiguration;

public final class ContainerApp extends Application {
    /** Absolute path the gadget is configured to read in every process. */
    private static final String AGENT = "/data/data/org.nb.container/files/agent.js";

    private Throwable initError;
    private boolean unsupported;

    @Override protected void attachBaseContext(Context context) {
        super.attachBaseContext(context);
        unpackAgent(context);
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
                    try {
                        System.loadLibrary("gadget");
                        android.util.Log.i("nbmod", "gadget loaded for " + packageName);
                    } catch (Throwable error) {
                        android.util.Log.e("nbmod", "gadget failed: " + error);
                        // The plain build ships no gadget; the game must still start.
                    }
                }
            });
        } catch (RuntimeException | LinkageError e) {
            initError = e;
        }
    }

    private void unpackAgent(Context context) {
        java.io.File out = new java.io.File(AGENT);
        java.io.File parent = out.getParentFile();
        if (parent == null || (!parent.isDirectory() && !parent.mkdirs())) return;
        try (java.io.InputStream in = context.getAssets().open("nb/agent.js");
             java.io.FileOutputStream stream = new java.io.FileOutputStream(out)) {
            byte[] buffer = new byte[65536];
            int read;
            while ((read = in.read(buffer)) > 0) stream.write(buffer, 0, read);
            android.util.Log.i("nbmod", "agent unpacked " + out.length());
        } catch (java.io.IOException error) {
            android.util.Log.e("nbmod", "agent unpack failed: " + error);
        }
    }

    Throwable initError() { return initError; }
    boolean isUnsupported() { return unsupported; }
}