package org.nb.sampleguest;

import android.app.Activity;
import android.os.Bundle;
import android.widget.TextView;

public final class SampleActivity extends Activity {
    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        TextView text = new TextView(this);
        text.setText("Контрольный экран");
        setContentView(text);
    }
}
