package io.github.co1in9.anywherereader;

import android.os.Bundle;
import android.view.KeyEvent;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    private volatile VolumeKeysPlugin volumeKeys;
    private int capturedVolumeKeys;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(VolumeKeysPlugin.class);
        registerPlugin(ApkUpdaterPlugin.class);
        super.onCreate(savedInstanceState);
        getBridge().getWebView().getSettings().setSupportZoom(false);
    }

    void setVolumeKeys(VolumeKeysPlugin plugin) {
        volumeKeys = plugin;
    }

    @Override
    public boolean dispatchKeyEvent(KeyEvent event) {
        int keyCode = event.getKeyCode();
        if (keyCode != KeyEvent.KEYCODE_VOLUME_UP && keyCode != KeyEvent.KEYCODE_VOLUME_DOWN) {
            return super.dispatchKeyEvent(event);
        }

        boolean previous = keyCode == KeyEvent.KEYCODE_VOLUME_UP;
        int keyMask = previous ? 1 : 2;
        if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) {
            capturedVolumeKeys &= ~keyMask;
            VolumeKeysPlugin plugin = volumeKeys;
            if (plugin != null) {
                capturedVolumeKeys |= keyMask;
                plugin.sendPageTurn(previous ? "prev" : "next");
                return true;
            }
        } else if ((capturedVolumeKeys & keyMask) != 0) {
            if (event.getAction() == KeyEvent.ACTION_UP) {
                capturedVolumeKeys &= ~keyMask;
            }
            return true;
        }

        return super.dispatchKeyEvent(event);
    }
}
