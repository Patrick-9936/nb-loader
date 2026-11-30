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
public final class UnsupportedAbiTest {
    @Test public void explainsIncompatibleArchitectureInsteadOfCrashing() throws Exception {
        UiDevice device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation());
        device.executeShellCommand("am start -W -n org.nb.container/.LaunchActivity");
        assertTrue(device.wait(Until.hasObject(By.text("Для этой сборки нужен Android с процессором ARM64.")), 12000));
        UiObject2 button = device.findObject(By.res("org.nb.container", "launch"));
        assertNotNull(button);
        assertFalse(button.isEnabled());
    }
}
