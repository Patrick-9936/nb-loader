package org.nb.container;

import android.app.Application;
import android.content.Context;
import android.os.Build;
import top.niunaijun.blackbox.BlackBoxCore;
import top.niunaijun.blackbox.app.configuration.AppLifecycleCallback;
import top.niunaijun.blackbox.app.configuration.ClientConfiguration;

public final class ContainerApp extends Application {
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

            // Guest processes run this same Application, so the callback is registered there too.
            BlackBoxCore.get().addAppLifecycleCallback(new AppLifecycleCallback() {
                @Override public void afterMainApplicationAttach(Application app, Context context) {
                    if (app == null || !BuildConfig.GUEST.equals(app.getPackageName())) return;
                    try {
                        System.loadLibrary("gadget");
                    } catch (Throwable ignored) {
                        // The plain build ships no gadget; the game must still start.
                    }
                }
            });
        } catch (RuntimeException | LinkageError e) {
            initError = e;
        }
    }

    /** The gadget reads its script from this path in every process. */
    private void unpackAgent(Context context) {
        java.io.File out = new java.io.File(context.getApplicationInfo().dataDir, "files/agent.js");
        java.io.File parent = out.getParentFile();
        if (parent == null || (!parent.isDirectory() && !parent.mkdirs())) return;
        try (java.io.InputStream in = context.getAssets().open("nb/agent.js");
             java.io.FileOutputStream stream = new java.io.FileOutputStream(out)) {
            byte[] buffer = new byte[65536];
            int read;
            while ((read = in.read(buffer)) > 0) stream.write(buffer, 0, read);
        } catch (java.io.IOException ignored) {
            // The plain build has no script asset.
        }
    }

    Throwable initError() { return initError; }
    boolean isUnsupported() { return unsupported; }
}