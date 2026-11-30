package org.nb.container;

import android.app.Application;
import android.content.Context;
import android.os.Build;
import top.niunaijun.blackbox.BlackBoxCore;
import top.niunaijun.blackbox.app.configuration.AppLifecycleCallback;
import top.niunaijun.blackbox.app.configuration.ClientConfiguration;

import java.io.File;

public final class ContainerApp extends Application {
    /**
     * Payloads are pushed into the app's private files directory, so the container
     * APK stays small and the mod is replaced by copying files, not rebuilding.
     */
    private static final String GADGET = "libgadget.so";
    private static final String CONFIG = "libgadget.config.so";

    private Throwable initError;
    private boolean unsupported;

    @Override protected void attachBaseContext(Context context) {
        super.attachBaseContext(context);
        stagePayload(context);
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

    /** The host process is not path-redirected, so it moves the payload into app data. */
    private static void stagePayload(Context context) {
        if (!context.getPackageName().equals(readProcessName())) return;
        java.io.File target = new java.io.File(context.getApplicationInfo().dataDir, "files");
        if (!target.isDirectory() && !target.mkdirs()) return;
        java.io.File source = context.getExternalFilesDir(null);
        if (source == null) return;
        for (String name : new String[] {GADGET, CONFIG, "agent.js"}) {
            java.io.File from = new java.io.File(source, name);
            java.io.File to = new java.io.File(target, name);
            if (!from.isFile() || (to.isFile() && to.length() == from.length())) continue;
            try (java.io.FileInputStream in = new java.io.FileInputStream(from);
                 java.io.FileOutputStream out = new java.io.FileOutputStream(to)) {
                byte[] buffer = new byte[1 << 16];
                int read;
                while ((read = in.read(buffer)) > 0) out.write(buffer, 0, read);
                android.util.Log.i("nbmod", "staged " + name + " " + to.length());
            } catch (java.io.IOException error) {
                android.util.Log.e("nbmod", "stage failed for " + name + ": " + error);
            }
        }
    }

    private static String readProcessName() {
        try (java.io.FileInputStream in = new java.io.FileInputStream("/proc/self/cmdline")) {
            byte[] buffer = new byte[256];
            int read = in.read(buffer);
            if (read <= 0) return "";
            int end = 0;
            while (end < read && buffer[end] != 0) end++;
            return new String(buffer, 0, end);
        } catch (java.io.IOException error) {
            return "";
        }
    }

    /** Loads the script runtime staged in the app's private directory. */
    private void loadGadget(Context context) {
        File library = new File(new File(context.getApplicationInfo().dataDir, "files"), GADGET);
        File config = new File(library.getParentFile(), CONFIG);
        if (!library.isFile() || !config.isFile()) {
            android.util.Log.w("nbmod", "payload missing: " + library.getAbsolutePath());
            return;
        }
        try {
            System.load(library.getAbsolutePath());
            android.util.Log.i("nbmod", "gadget loaded, " + library.length() + " bytes");
        } catch (Throwable error) {
            android.util.Log.e("nbmod", "gadget load failed: " + error);
        }
    }

    /** Shown on the launcher screen so a missing or stale payload is obvious. */
    static String describePayload() {
        File files = new File("/data/data/org.nb.container/files");
        File gadget = new File(files, GADGET);
        File agent = new File(files, "agent.js");
        return (gadget.isFile() ? "gadget " + gadget.length() : "нет gadget")
                + ", " + (agent.isFile() ? "agent " + agent.length() : "нет agent");
    }

    Throwable initError() { return initError; }
    boolean isUnsupported() { return unsupported; }
}