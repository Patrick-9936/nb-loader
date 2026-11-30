package org.nb.container;

import android.app.Application;
import android.content.Context;
import android.os.Build;
import top.niunaijun.blackbox.BlackBoxCore;
import top.niunaijun.blackbox.app.configuration.AppLifecycleCallback;
import top.niunaijun.blackbox.app.configuration.ClientConfiguration;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;

public final class ContainerApp extends Application {
    /**
     * Payloads live outside the APK so they can be replaced by copying a file.
     * External storage is mounted noexec, so the library is copied to app data before loading.
     */
    public static final String MOD_DIR = "/sdcard/Android/data/org.nb.container/files";
    private static final String GADGET = "libgadget.so";
    private static final String CONFIG = "libgadget.config.so";
    private static final String AGENT = "agent.js";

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
                    loadGadget(context);
                }
            });
        } catch (RuntimeException | LinkageError e) {
            initError = e;
        }
    }

    /** Copies the payload into app data when it changed, then loads it. */
    private void loadGadget(Context context) {
        File internal = new File(context.getApplicationInfo().dataDir, "files");
        if (!internal.isDirectory() && !internal.mkdirs()) return;
        File library = new File(internal, GADGET);
        if (sync(GADGET, library)) sync(CONFIG, new File(internal, CONFIG));
        if (library.isFile()) {
            try {
                System.load(library.getAbsolutePath());
                android.util.Log.i("nbmod", "gadget loaded from data, " + library.length() + " bytes");
                return;
            } catch (Throwable error) {
                android.util.Log.e("nbmod", "gadget load failed: " + error);
            }
        }
        try {
            System.loadLibrary("gadget");
            android.util.Log.i("nbmod", "gadget loaded from apk");
        } catch (Throwable error) {
            android.util.Log.e("nbmod", "gadget unavailable: " + error);
        }
    }

    /** Replaces the copy only when size differs; returns true when a copy is present afterwards. */
    private static boolean sync(String name, File target) {
        File source = new File(MOD_DIR, name);
        if (!source.isFile()) return target.isFile();
        if (target.isFile() && target.length() == source.length()) return true;
        try (FileInputStream in = new FileInputStream(source);
             FileOutputStream out = new FileOutputStream(target)) {
            byte[] buffer = new byte[1 << 16];
            int read;
            while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
            return true;
        } catch (IOException error) {
            android.util.Log.e("nbmod", "payload copy failed: " + error);
            return target.isFile();
        }
    }

    /** Shows what is actually staged, so a stale payload is obvious. */
    static String describePayload() {
        File gadget = new File(MOD_DIR, GADGET);
        File agent = new File(MOD_DIR, AGENT);
        return (gadget.isFile() ? "gadget " + gadget.length() : "no gadget")
                + ", " + (agent.isFile() ? "agent " + agent.length() : "no agent");
    }

    Throwable initError() { return initError; }
    boolean isUnsupported() { return unsupported; }
}