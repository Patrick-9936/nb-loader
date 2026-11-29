package com.blazehealth.tracker.activity;

import android.app.Activity;
import android.content.pm.ApplicationInfo;
import android.graphics.Color;
import android.os.Bundle;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.File;

import top.niunaijun.blackbox.BlackBoxCore;
import top.niunaijun.blackbox.entity.pm.InstallResult;

/**
 * Entry screen: pulls the game that is already installed on the device into the
 * BlackBox container and launches it. No license server, no key.
 */
public class LaunchActivity extends Activity {

    /** Null's Brawl 70.877 */
    public static final String GAME_PACKAGE = "daniillnull.nulls.brawlstars";

    private TextView status;
    private String target = GAME_PACKAGE;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        String extra = getIntent() == null ? null : getIntent().getStringExtra("pkg");
        if (extra != null && extra.length() > 0) {
            target = extra;
        }

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER_HORIZONTAL);
        root.setPadding(56, 160, 56, 56);
        root.setBackgroundColor(Color.parseColor("#0B0F14"));

        TextView title = new TextView(this);
        title.setText("NB Loader");
        title.setTextColor(Color.parseColor("#E6EDF3"));
        title.setTextSize(28f);
        title.setGravity(Gravity.CENTER);
        root.addView(title);

        status = new TextView(this);
        status.setTextColor(Color.parseColor("#8B949E"));
        status.setTextSize(14f);
        status.setGravity(Gravity.CENTER);
        status.setPadding(0, 36, 0, 36);
        status.setText("starting...");
        root.addView(status);

        Button launch = new Button(this);
        launch.setText("LAUNCH");
        launch.setOnClickListener(v -> bootstrap());
        root.addView(launch, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT));

        setContentView(root);
        bootstrap();
    }

    private void log(String message) {
        android.util.Log.i("nbmod", message);
    }

    private void setStatus(String text) {
        runOnUiThread(() -> status.setText(text));
    }

    private boolean installedOnDevice() {
        try {
            getPackageManager().getApplicationInfo(target, 0);
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private String sourceDir() {
        try {
            ApplicationInfo info = getPackageManager().getApplicationInfo(target, 0);
            return info.sourceDir;
        } catch (Throwable ignored) {
            return null;
        }
    }

    private void bootstrap() {
        // BlackBox internals toast from the caller thread, so this must run on the UI thread.
        try {
                BlackBoxCore core = BlackBoxCore.get();
                log("bootstrap start");

                InstallResult gms = core.installGms(0);
                log("gms: " + (gms == null ? "null" : gms.success + " " + gms.msg));

                if (core.isInstalled(target, 0)) {
                    setStatus("already in container, launching");
                    log("game already installed");
                    core.launchApk(target, 0);
                    return;
                }

                if (!installedOnDevice()) {
                    setStatus("game not installed on device");
                    return;
                }

                String dir = sourceDir();
                if (dir == null) {
                    setStatus("cannot resolve game apk path");
                    return;
                }
                setStatus("installing into container...");
                InstallResult result = core.installPackageAsUser(new File(dir), 0);
                log("game install: " + (result == null ? "null" : result.success + " " + result.msg));
                if (result == null || !result.success) {
                    setStatus("install failed: " + (result == null ? "null" : result.msg));
                    return;
                }

                setStatus("launching " + target);
                boolean ok = core.launchApk(target, 0);
                log("launch result " + ok);
                if (!ok) {
                    setStatus("launch refused by container");
                }
        } catch (Throwable t) {
            setStatus("error: " + t);
        }
    }
}