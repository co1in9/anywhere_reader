package io.github.co1in9.anywherereader;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Log;
import androidx.core.content.FileProvider;
import androidx.core.content.pm.PackageInfoCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "ApkUpdater")
public class ApkUpdaterPlugin extends Plugin {
    private static final String RELEASES = "https://github.com/co1in9/anywhere_reader/releases/download/";
    private static final long MAX_BYTES = 100L * 1024 * 1024;
    private final AtomicBoolean downloading = new AtomicBoolean();

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String tag = call.getString("tag");
        if (tag == null || !tag.matches("v[0-9]{1,9}\\.[0-9]{1,9}\\.[0-9]{1,9}")) {
            call.reject("无效的更新版本");
            return;
        }
        PackageManager packages = getContext().getPackageManager();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packages.canRequestPackageInstalls()) {
            getActivity().runOnUiThread(() -> {
                try {
                    getActivity().startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                            Uri.fromParts("package", getContext().getPackageName(), null)));
                    JSObject result = new JSObject();
                    result.put("permissionRequired", true);
                    call.resolve(result);
                } catch (RuntimeException error) {
                    call.reject("无法打开安装权限设置", error);
                }
            });
            return;
        }
        if (!downloading.compareAndSet(false, true)) {
            call.reject("已有更新正在下载");
            return;
        }
        new Thread(() -> fetchAndInstall(call, tag), "apk-update-download").start();
    }

    private void fetchAndInstall(PluginCall call, String tag) {
        File directory = new File(getContext().getCacheDir(), "apk-update");
        File partial = new File(directory, "download.apk");
        File apk = new File(directory, "update.apk");
        try {
            if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException("无法创建下载目录");
            download(new URL(RELEASES + tag + "/anywhere-reader-" + tag + ".apk"), partial);
            PackageManager packages = getContext().getPackageManager();
            String appId = getContext().getPackageName();
            PackageInfo candidate = packages.getPackageArchiveInfo(partial.getAbsolutePath(), 0);
            PackageInfo installed = packages.getPackageInfo(appId, 0);
            if (candidate == null || !appId.equals(candidate.packageName) ||
                    !tag.substring(1).equals(candidate.versionName) ||
                    PackageInfoCompat.getLongVersionCode(candidate) <= PackageInfoCompat.getLongVersionCode(installed)) {
                throw new IOException("更新包不匹配，或版本不高于当前安装版本");
            }
            if (!partial.renameTo(apk)) throw new IOException("无法保存更新包");
            getActivity().runOnUiThread(() -> {
                try {
                    Uri uri = FileProvider.getUriForFile(getContext(), appId + ".fileprovider", apk);
                    Intent installer = new Intent(Intent.ACTION_INSTALL_PACKAGE)
                            .setDataAndType(uri, "application/vnd.android.package-archive")
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    // Never grant access to a third-party activity claiming APK files.
                    List<ResolveInfo> installers = packages.queryIntentActivities(installer,
                            PackageManager.MATCH_DEFAULT_ONLY | PackageManager.MATCH_SYSTEM_ONLY);
                    if (installers.isEmpty()) {
                        call.reject("找不到系统 APK 安装器");
                        return;
                    }
                    ResolveInfo systemInstaller = installers.get(0);
                    installer.setClassName(systemInstaller.activityInfo.packageName, systemInstaller.activityInfo.name);
                    getActivity().startActivity(installer);
                    call.resolve(new JSObject());
                } catch (RuntimeException error) {
                    call.reject("无法打开 Android 安装器", error);
                } finally {
                    downloading.set(false);
                }
            });
        } catch (Exception error) {
            Log.w("ApkUpdater", "APK update could not be prepared", error);
            if (partial.exists()) partial.delete();
            downloading.set(false);
            call.reject("无法下载安装包：" + error.getMessage(), error);
        }
    }

    private static void download(URL url, File output) throws IOException {
        for (int redirect = 0; redirect < 5; redirect++) {
            String host = url.getHost();
            if (!"https".equals(url.getProtocol()) ||
                    !(host.equals("github.com") || host.equals("release-assets.githubusercontent.com") ||
                            host.equals("objects.githubusercontent.com"))) {
                throw new IOException("下载地址不是 GitHub Release");
            }
            HttpURLConnection connection = (HttpURLConnection) url.openConnection();
            try {
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(15_000);
                connection.setReadTimeout(25_000);
                int status = connection.getResponseCode();
                if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                    String location = connection.getHeaderField("Location");
                    if (location == null) throw new IOException("缺少下载跳转地址");
                    url = new URL(url, location);
                    continue;
                }
                if (status != 200) throw new IOException("GitHub HTTP " + status);
                long expected = connection.getContentLengthLong();
                if (expected > MAX_BYTES) throw new IOException("更新包过大");
                try (InputStream in = connection.getInputStream(); FileOutputStream out = new FileOutputStream(output)) {
                    byte[] buffer = new byte[32768];
                    long total = 0;
                    for (int read; (read = in.read(buffer)) != -1; ) {
                        total += read;
                        if (total > MAX_BYTES) throw new IOException("更新包过大");
                        out.write(buffer, 0, read);
                    }
                    if (total == 0 || (expected >= 0 && total != expected))
                        throw new IOException("下载不完整");
                }
                return;
            } finally {
                connection.disconnect();
            }
        }
        throw new IOException("下载跳转次数过多");
    }
}
