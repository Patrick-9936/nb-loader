package org.nb.container;

import android.app.Activity;
import android.content.pm.PackageManager;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.widget.Button;
import android.widget.TextView;
import top.niunaijun.blackbox.BlackBoxCore;
import top.niunaijun.blackbox.entity.pm.InstallResult;

public final class LaunchActivity extends Activity {
    private static final int USER = 0;
    private final HandlerThread worker = new HandlerThread("container-launch");
    private Button launch;
    private TextView status;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        setContentView(R.layout.launch);
        launch = findViewById(R.id.launch);
        status = findViewById(R.id.status);
        ContainerApp application = (ContainerApp) getApplication();
        if (application.isUnsupported()) {
            launch.setEnabled(false);
            status.setText(R.string.unsupported);
            return;
        }
        Throwable error = application.initError();
        if (error != null) {
            status.setText(getString(R.string.unavailable, error.getClass().getSimpleName()));
            launch.setEnabled(false);
            return;
        }
        worker.start();
        Handler handler = new Handler(worker.getLooper());
        status.setText(getString(R.string.ready) + "\n" + ContainerApp.describePayload());
        launch.setOnClickListener(view -> {
            launch.setEnabled(false);
            status.setText(R.string.installing);
            handler.post(this::openGuest);
        });
    }

    private void openGuest() {
        try {
            BlackBoxCore core = BlackBoxCore.get();
            if (!core.isInstalled(BuildConfig.GUEST, USER)) {
                getPackageManager().getApplicationInfo(BuildConfig.GUEST, 0);
                InstallResult result = core.installPackageAsUser(BuildConfig.GUEST, USER);
                if (result == null || !result.success) {
                    String reason = result == null || result.msg == null || result.msg.isEmpty()
                            ? getString(R.string.no_service) : result.msg;
                    update(getString(R.string.not_imported, reason), true);
                    return;
                }
            }
            if (isFinishing() || isDestroyed()) return;
            update(getString(R.string.opening), false);
            boolean accepted = core.launchApk(BuildConfig.GUEST, USER);
            update(getString(accepted ? R.string.dispatched : R.string.not_opened), true);
        } catch (PackageManager.NameNotFoundException e) {
            update(getString(R.string.missing), true);
        } catch (RuntimeException | LinkageError e) {
            update(getString(R.string.unavailable, e.getClass().getSimpleName()), true);
        }
    }

    private void update(String text, boolean ready) {
        runOnUiThread(() -> {
            if (!isFinishing() && !isDestroyed()) {
                status.setText(text);
                launch.setEnabled(ready);
            }
        });
    }

    @Override protected void onDestroy() {
        worker.quitSafely();
        super.onDestroy();
    }
}
