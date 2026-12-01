package io.github.co1in9.anywherereader;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "VolumeKeys")
public class VolumeKeysPlugin extends Plugin {
    @PluginMethod
    public void setEnabled(PluginCall call) {
        boolean enabled = call.getBoolean("enabled", false);
        ((MainActivity) getActivity()).setVolumeKeys(enabled ? this : null);
        call.resolve();
    }

    void sendPageTurn(String direction) {
        getBridge().execute(() -> {
            JSObject data = new JSObject();
            data.put("direction", direction);
            notifyListeners("pageTurn", data);
        });
    }
}
