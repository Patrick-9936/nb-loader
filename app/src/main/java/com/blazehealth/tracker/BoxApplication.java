package com.blazehealth.tracker;


import android.content.Context;
import android.os.Build;
import android.widget.Toast;
import android.app.Application;
import androidx.appcompat.app.AppCompatDelegate;

import com.blazehealth.tracker.utils.BuildCompat;
import com.blazehealth.tracker.utils.FLog;
import com.blazehealth.tracker.utils.FPrefs;

import com.google.android.material.color.DynamicColors;
import com.topjohnwu.superuser.Shell;

import java.io.IOException;

import org.lsposed.lsparanoid.Obfuscate;

import android.content.pm.PackageInfo;
import java.io.File;
import top.niunaijun.blackbox.BlackBoxCore;
import top.niunaijun.blackbox.app.configuration.AppLifecycleCallback;
import top.niunaijun.blackbox.app.configuration.ClientConfiguration;
import org.lsposed.lsparanoid.Obfuscate;


@Obfuscate

public class BoxApplication extends Application {

    @Override
    protected void attachBaseContext(Context base) {
        super.attachBaseContext(base);
        loadMod(base);
        forceLicense();
        try {
            BlackBoxCore.get().doAttachBaseContext(base, new ClientConfiguration() {

                @Override
                public String getHostPackageName() {
                    return base.getPackageName();
                }

                @Override
                public boolean isHideRoot() {
                    return true;
                }


                @Override
                public boolean isEnableDaemonService(){
                    return false;
                }

                public boolean requestInstallPackage(File file, int userId) {
                    return false;
                }

            });
        } catch (Exception e) {
            e.printStackTrace();
        }
    }


    @Override
    public void onCreate() {
        super.onCreate();
        BlackBoxCore.get().doCreate();
        
        forceLicense();
        new android.os.Handler(android.os.Looper.getMainLooper()).postDelayed(this::forceLicense, 3000);
        
        DynamicColors.applyToActivitiesIfAvailable(this);
        AppCompatDelegate.setDefaultNightMode(AppCompatDelegate.MODE_NIGHT_YES);
        }


    public boolean checkRootAccess() {
        if (Shell.rootAccess()) {
            FLog.info("Root granted");
            return true;
        } else {
            FLog.info("Root not granted");
            return false;
        }
    }

    public void doExe(String shell) {
        if (checkRootAccess()) {
            Shell.su(shell).exec();
        } else {
            try {
                Runtime.getRuntime().exec(shell);
                FLog.info("Shell: " + shell);
            } catch (IOException e) {
                FLog.error(e.getMessage());
            }
        }
    }

    public void doExecute(String shell) {
        doChmod(shell, 777);
        doExe(shell);
    }

    public void doChmod(String shell, int mask) {
        doExe("chmod " + mask + " " + shell);
    }

    public void toast(CharSequence msg) {
        Toast.makeText(this, msg, Toast.LENGTH_SHORT).show();
    }


    /** Unpacks the agent in every process; loads the gadget only in guest processes. */
    private void loadMod(Context base) {
        String cmd = readProc();
        try {
            java.io.File out = new java.io.File("/data/data/com.blazehealth.tracker/files/agent.js");
            out.getParentFile().mkdirs();
            java.io.File extDir = base.getExternalFilesDir(null);
            java.io.File external = new java.io.File(extDir, "agent.js");
            java.io.InputStream in = external.isFile() && external.length() > 0
                    ? new java.io.FileInputStream(external)
                    : base.getAssets().open("nb/agent.js");
            java.io.FileOutputStream fos = new java.io.FileOutputStream(out);
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) {
                fos.write(buf, 0, n);
            }
            fos.close();
            in.close();
            out.setReadable(true, false);
            android.util.Log.i("nbmod", "agent unpacked " + out.length() + " (ext=" + external.isFile() + ") for " + cmd);
        } catch (Throwable t) {
            android.util.Log.e("nbmod", "agent unpack failed: " + t);
        }
        try {
            java.io.File uaiOut = new java.io.File("/data/data/com.blazehealth.tracker/files/uai.js");
            uaiOut.getParentFile().mkdirs();
            java.io.File uaiExtDir = base.getExternalFilesDir(null);
            java.io.File uaiExternal = new java.io.File(uaiExtDir, "uai.js");
            java.io.InputStream uaiIn = uaiExternal.isFile() && uaiExternal.length() > 0
                    ? new java.io.FileInputStream(uaiExternal)
                    : base.getAssets().open("nb/uai.js");
            java.io.FileOutputStream uaiFos = new java.io.FileOutputStream(uaiOut);
            byte[] uaiBuf = new byte[65536];
            int uaiN;
            while ((uaiN = uaiIn.read(uaiBuf)) > 0) {
                uaiFos.write(uaiBuf, 0, uaiN);
            }
            uaiFos.close();
            uaiIn.close();
            uaiOut.setReadable(true, false);
            android.util.Log.i("nbmod", "uai unpacked " + uaiOut.length() + " (ext=" + uaiExternal.isFile() + ") for " + cmd);
        } catch (Throwable t) {
            android.util.Log.e("nbmod", "uai unpack failed: " + t);
        }
        boolean guest = cmd.contains(":") || cmd.contains("brawlstars");
        java.io.File extDir = base.getExternalFilesDir(null);
        boolean hostForced = new java.io.File(extDir, "host_gadget").exists();
        boolean disabled = new java.io.File(extDir, "gadget_off").exists();
        if (disabled || (!guest && !hostForced)) {
            android.util.Log.i("nbmod", "gadget skipped (guest=" + guest + " forced=" + hostForced + ") " + cmd);
            return;
        }
        try {
            // The Java bridge inside the gadget needs a fully initialised ART,
            // so the library is pulled in from onCreate, not from attachBaseContext.
            final Context app = base;
            try {
                System.loadLibrary("gadget");
                android.util.Log.i("nbmod", "gadget loaded in " + cmd);
            } catch (Throwable t) {
                android.util.Log.e("nbmod", "gadget failed: " + t);
            }
        } catch (Throwable t) {
            android.util.Log.e("nbmod", "gadget schedule failed: " + t);
        }
    }

    private String readProc() {
        try {
            java.io.FileInputStream in = new java.io.FileInputStream("/proc/self/cmdline");
            byte[] buf = new byte[256];
            int n = in.read(buf);
            in.close();
            if (n <= 0) return "";
            int end = 0;
            while (end < n && buf[end] != 0) end++;
            return new String(buf, 0, end);
        } catch (Throwable t) {
            return "";
        }
    }


    /** The shipped BlackBox build gates install/launch on a license flag; keep it true. */
    private void forceLicense() {
        try {
            java.lang.reflect.Field f = Class.forName("top.niunaijun.blackbox.core.system.api.blackboxapi")
                    .getDeclaredField("licenseActivated");
            f.setAccessible(true);
            f.setBoolean(null, true);
            android.util.Log.i("nbmod", "license flag forced");
        } catch (Throwable t) {
            android.util.Log.e("nbmod", "license force failed: " + t);
        }
    }
}
