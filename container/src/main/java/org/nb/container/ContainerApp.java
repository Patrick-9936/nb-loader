package org.nb.container;

import android.app.Application;
import android.content.Context;
import top.niunaijun.blackbox.BlackBoxCore;
import top.niunaijun.blackbox.app.configuration.ClientConfiguration;

public final class ContainerApp extends Application {
    private Throwable initError;

    @Override protected void attachBaseContext(Context context) {
        super.attachBaseContext(context);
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
        if (initError != null) return;
        try {
            BlackBoxCore.get().doCreate();
        } catch (RuntimeException | LinkageError e) {
            initError = e;
        }
    }

    Throwable initError() { return initError; }
}
