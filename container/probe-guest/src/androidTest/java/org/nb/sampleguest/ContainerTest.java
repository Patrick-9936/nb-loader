package org.nb.sampleguest;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.uiautomator.By;
import androidx.test.uiautomator.UiDevice;
import androidx.test.uiautomator.UiObject2;
import androidx.test.uiautomator.Until;
import org.junit.Test;
import org.junit.runner.RunWith;

import static org.junit.Assert.*;

@RunWith(AndroidJUnit4.class)
public final class ContainerTest {
    private static final String HOST = "org.nb.container";
    private final UiDevice device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation());

    private void open(String host) throws Exception {
        device.pressHome();
        String start = device.executeShellCommand("am start -W -n " + host + "/" + HOST + ".LaunchActivity");
        assertFalse(start, start.contains("Error"));
        UiObject2 button = device.wait(Until.findObject(By.res(host, "launch")), 15000);
        assertNotNull("Не открылось окно контейнера: " + start + "; активен пакет " + device.getCurrentPackageName(), button);
        button.click();
    }

    @Test public void missingGuestIsReported() throws Exception {
        open(HOST);
        assertTrue("Лоадер не сообщил об отсутствующей игре", device.wait(Until.hasObject(
                By.text("Игра не установлена в этом профиле Android.")), 20000));
    }

    @Test public void guestWindowIsActuallyShownInsideHost() throws Exception {
        String host = HOST + ".testhost";
        open(host);
        assertTrue("Не появилось содержимое гостевого окна", device.wait(Until.hasObject(
                By.text("Контрольный экран")), 40000));
        String tasks = device.executeShellCommand("dumpsys activity activities");
        boolean virtualTask = false;
        for (String line : tasks.split("\n")) {
            if ((line.contains("topResumedActivity") || line.contains("mResumedActivity")) &&
                    line.contains(host + "/top.niunaijun.blackbox.proxy.ProxyActivity")) virtualTask = true;
        }
        assertTrue("Окно открыто вне контейнера", virtualTask);
    }
}
