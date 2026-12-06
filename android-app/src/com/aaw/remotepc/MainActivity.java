package com.aaw.remotepc;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.DialogInterface;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.graphics.Bitmap;
import android.net.http.SslError;
import android.webkit.SslErrorHandler;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.util.Locale;

public class MainActivity extends Activity {
    private static final int PAGE_TIMEOUT_MS = 12000;
    private static final int PAGE_BACKGROUND = Color.rgb(11, 16, 24);
    private static final int MUTED_TEXT = Color.rgb(174, 188, 207);

    private WebView web;
    private FrameLayout connectionPanel;
    private TextView connectionTitle, connectionMessage, connectionAddress, connectionCheck;
    private Button retryButton, previousButton;
    private AlertDialog addressDialog;
    private boolean resumed, loading;
    private int attempt;
    private Runnable pageTimeout;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(PAGE_BACKGROUND);
        web = new WebView(this);
        web.setBackgroundColor(PAGE_BACKGROUND);
        root.addView(web, new FrameLayout.LayoutParams(-1, -1));
        connectionPanel = createConnectionPanel();
        root.addView(connectionPanel, new FrameLayout.LayoutParams(-1, -1));
        setContentView(root);
        applySystemInsets(root);

        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        web.setWebViewClient(new ConnectionClient());
        web.setWebChromeClient(new WebChromeClient());
        web.addJavascriptInterface(new JsBridge(), "NativeHost");

        String saved = current();
        if (saved.isEmpty()) {
            showConnectionPanel("连接电脑", "先填写电脑端地址。", "", false);
            askUrl(null);
        } else {
            loadServer(saved);
        }
    }

    private void applySystemInsets(FrameLayout root) {
        if (Build.VERSION.SDK_INT < 35) return;
        root.setOnApplyWindowInsetsListener(new View.OnApplyWindowInsetsListener() {
            @Override public WindowInsets onApplyWindowInsets(View view, WindowInsets insets) {
                Insets safe = insets.getInsets(WindowInsets.Type.systemBars()
                        | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return WindowInsets.CONSUMED;
            }
        });
        WindowInsetsController controller = getWindow().getInsetsController();
        if (controller != null) controller.setSystemBarsAppearance(0,
                WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                        | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
        root.requestApplyInsets();
    }

    private FrameLayout createConnectionPanel() {
        FrameLayout panel = new FrameLayout(this);
        panel.setBackgroundColor(PAGE_BACKGROUND);
        LinearLayout content = new LinearLayout(this);
        content.setOrientation(LinearLayout.VERTICAL);
        content.setPadding(dp(24), dp(12), dp(24), dp(12));
        FrameLayout.LayoutParams layout = new FrameLayout.LayoutParams(-1, -2, Gravity.CENTER);
        panel.addView(content, layout);

        connectionTitle = addText(content, 24, Color.WHITE);
        connectionTitle.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        connectionMessage = addText(content, 16, MUTED_TEXT);
        connectionAddress = addText(content, 14, MUTED_TEXT);
        connectionCheck = addText(content, 14, MUTED_TEXT);

        retryButton = addButton(content, "重试");
        retryButton.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View view) {
                if (!current().isEmpty()) loadServer(current());
            }
        });
        Button changeAddress = addButton(content, "更改电脑地址");
        changeAddress.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View view) { askUrl(current()); }
        });
        previousButton = addButton(content, "切回上次可用地址");
        previousButton.setOnClickListener(new View.OnClickListener() {
            @Override public void onClick(View view) {
                String previous = preferences().getString("last_reachable_server", "");
                if (!previous.isEmpty()) chooseServer(previous);
            }
        });
        return panel;
    }

    private TextView addText(LinearLayout parent, int size, int color) {
        TextView label = new TextView(this);
        label.setTextSize(size);
        label.setTextColor(color);
        label.setPadding(0, dp(4), 0, dp(4));
        parent.addView(label);
        return label;
    }

    private Button addButton(LinearLayout parent, String text) {
        Button button = new Button(this);
        button.setText(text);
        button.setAllCaps(false);
        parent.addView(button, new LinearLayout.LayoutParams(-1, -2));
        return button;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private SharedPreferences preferences() {
        return getSharedPreferences("rpc", MODE_PRIVATE);
    }

    private String current() {
        return preferences().getString("server", "");
    }

    private static String origin(String url) {
        if (url == null) return "";
        Uri uri = Uri.parse(url);
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (!("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme))
                || host == null || host.isEmpty() || uri.getUserInfo() != null) return "";
        int port = uri.getPort();
        if (port == 0 || port > 65535) return "";
        boolean defaultPort = port < 0 || ("http".equalsIgnoreCase(scheme) ? port == 80 : port == 443);
        if (host.indexOf(':') >= 0 && !host.startsWith("[")) host = "[" + host + "]";
        return scheme.toLowerCase(Locale.ROOT) + "://" + host.toLowerCase(Locale.ROOT)
                + (defaultPort ? "" : ":" + port);
    }

    private static boolean sameOrigin(String first, String second) {
        String origin = origin(first);
        return !origin.isEmpty() && origin.equals(origin(second));
    }

    private static String normalize(String value) {
        String url = value == null ? "" : value.trim().replace('：', ':');
        if (url.isEmpty()) return "";
        if (!url.contains("://")) url = "http://" + url;
        String server = origin(url);
        return server.isEmpty() ? "" : server + "/";
    }

    private static boolean isLocalAddress(String address) {
        String host = Uri.parse(address).getHost();
        return host != null && (host.startsWith("192.168.") || host.startsWith("10.")
                || host.matches("172\\.(1[6-9]|2[0-9]|3[01])\\..+") || host.endsWith(".local"));
    }

    private void showConnectionPanel(String title, String message, String address, boolean retry) {
        connectionTitle.setText(title);
        connectionMessage.setText(message);
        connectionAddress.setText(address);
        connectionCheck.setText("");
        retryButton.setVisibility(retry ? View.VISIBLE : View.GONE);
        String previous = preferences().getString("last_reachable_server", "");
        previousButton.setVisibility(!previous.isEmpty() && !sameOrigin(previous, address) ? View.VISIBLE : View.GONE);
        connectionPanel.setVisibility(View.VISIBLE);
        web.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
    }

    private void loadServer(String server) {
        web.stopLoading();
        beginLoad(server);
        web.loadUrl(server);
    }

    private void beginLoad(String server) {
        int generation = ++attempt;
        loading = true;
        cancelPageTimeout();
        showConnectionPanel("正在连接电脑", "正在加载控制台。", server, false);
        pageTimeout = new Runnable() {
            @Override public void run() {
                if (loading && attempt == generation) {
                    pageFailed(server, "等待电脑响应超时。");
                    web.stopLoading();
                }
            }
        };
        connectionPanel.postDelayed(pageTimeout, PAGE_TIMEOUT_MS);
    }

    private void cancelPageTimeout() {
        if (pageTimeout != null) connectionPanel.removeCallbacks(pageTimeout);
        pageTimeout = null;
    }

    private void pageFailed(String url, String reason) {
        if (!loading || !sameOrigin(url, current())) return;
        loading = false;
        cancelPageTimeout();
        showConnectionPanel("连接电脑失败", reason, current(), true);
        if (isLocalAddress(url)) verifyLocalRoute(current(), attempt);
    }

    private void verifyLocalRoute(String address, int generation) {
        new Thread(new Runnable() {
            @Override public void run() {
                final String detail = probeLocalRoute(address);
                runOnUiThread(new Runnable() {
                    @Override public void run() {
                        if (attempt == generation && !loading && !isFinishing() && !isDestroyed()
                                && connectionPanel.getVisibility() == View.VISIBLE) connectionCheck.setText(detail);
                    }
                });
            }
        }, "remote-pc-lan-check").start();
    }

    private String probeLocalRoute(String address) {
        HttpURLConnection probe = null;
        try {
            probe = (HttpURLConnection) new URL(address).openConnection(Proxy.NO_PROXY);
            probe.setInstanceFollowRedirects(false);
            probe.setConnectTimeout(2500);
            probe.setReadTimeout(3000);
            int code = probe.getResponseCode();
            return code == HttpURLConnection.HTTP_OK
                    ? "手机已连到该地址，但网页组件未加载控制台。可重试，或切回公网地址。"
                    : "手机已收到 HTTP " + code + "。请核对电脑地址和端口。";
        } catch (SocketTimeoutException error) {
            return "手机未收到电脑响应。请检查手机和电脑是否连到同一个 Wi-Fi。";
        } catch (Exception error) {
            return "手机无法连接该局域网地址。请核对 Wi-Fi、电脑地址和端口。";
        } finally {
            if (probe != null) probe.disconnect();
        }
    }

    private class ConnectionClient extends WebViewClient {
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return request.isForMainFrame() && !sameOrigin(current(), request.getUrl().toString());
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, String url) {
            return !sameOrigin(current(), url);
        }

        @Override
        public void onPageStarted(WebView view, String url, Bitmap favicon) {
            if (!loading && sameOrigin(current(), url)) beginLoad(url);
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (!loading || !sameOrigin(current(), url)) return;
            int generation = attempt;
            view.evaluateJavascript("Boolean(document.getElementById('app') && document.getElementById('pairForm'))",
                    new ValueCallback<String>() {
                        @Override public void onReceiveValue(String result) {
                            if (attempt != generation || !loading || !sameOrigin(current(), url)) return;
                            if (!"true".equals(result)) {
                                pageFailed(url, "此地址返回的页面无法启动遥控台。");
                                return;
                            }
                            loading = false;
                            cancelPageTimeout();
                            preferences().edit().putString("last_reachable_server", current()).apply();
                            connectionPanel.setVisibility(View.GONE);
                            web.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
                        }
                    });
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (!request.isForMainFrame()) return;
            int code = error.getErrorCode();
            String reason = error.getDescription().toString();
            if (reason.contains("ERR_ABORTED")) return;
            if (code == ERROR_TIMEOUT) reason = "等待电脑响应超时。";
            else if (code == ERROR_CONNECT) reason = "无法连接到电脑端口。";
            else if (code == ERROR_HOST_LOOKUP) reason = "无法解析电脑地址。";
            else if (reason.contains("ERR_CLEARTEXT_NOT_PERMITTED")) reason = "Android 拒绝加载此 HTTP 地址。";
            pageFailed(request.getUrl().toString(), reason);
        }

        @Override
        public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            handler.cancel();
            pageFailed(error.getUrl(), "电脑端 HTTPS 证书无法验证。");
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            if (request.isForMainFrame()) pageFailed(request.getUrl().toString(),
                    "服务器返回 HTTP " + response.getStatusCode() + "。");
        }
    }

    private void chooseServer(String server) {
        if (!sameOrigin(current(), server)) stopBackgroundLink();
        preferences().edit().putString("server", server).apply();
        loadServer(server);
    }

    private void stopBackgroundLink() {
        stopService(new Intent(this, BackgroundConnection.class));
    }

    private void reportLifecycle(String value) {
        if (web != null) web.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('rpc-native-state',{detail:'" + value + "'}))", null);
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        reportLifecycle("foreground");
    }

    @Override
    protected void onPause() {
        resumed = false;
        reportLifecycle("background");
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        cancelPageTimeout();
        if (web != null) {
            web.stopLoading();
            web.removeJavascriptInterface("NativeHost");
            if (web.getParent() instanceof ViewGroup) ((ViewGroup) web.getParent()).removeView(web);
            web.destroy();
        }
        super.onDestroy();
    }

    private void askUrl(final String old) {
        if (addressDialog != null && addressDialog.isShowing()) return;
        final EditText input = new EditText(this);
        input.setSingleLine(true);
        input.setHint("例如 http://192.168.1.102:8787");
        if (old != null && !old.isEmpty()) {
            input.setText(old);
            input.selectAll();
        }
        addressDialog = new AlertDialog.Builder(this)
                .setTitle("电脑端地址")
                .setMessage("输入局域网地址或公网 HTTPS 地址。")
                .setView(input)
                .setPositiveButton("连接", null)
                .setNegativeButton("取消", null)
                .setNeutralButton("清除配对", new DialogInterface.OnClickListener() {
                    @Override public void onClick(DialogInterface dialog, int which) { clearPairing(); }
                }).create();
        addressDialog.setOnShowListener(new DialogInterface.OnShowListener() {
            @Override public void onShow(DialogInterface dialog) {
                addressDialog.getButton(DialogInterface.BUTTON_POSITIVE).setOnClickListener(new View.OnClickListener() {
                    @Override public void onClick(View view) {
                        String address = normalize(input.getText().toString());
                        if (address.isEmpty()) {
                            input.setError("请填写有效的电脑端地址");
                            return;
                        }
                        addressDialog.dismiss();
                        chooseServer(address);
                    }
                });
            }
        });
        addressDialog.show();
    }

    private void clearPairing() {
        stopBackgroundLink();
        web.evaluateJavascript("localStorage.removeItem('rpc-token')", null);
        preferences().edit().remove("server").apply();
        loading = false;
        cancelPageTimeout();
        web.stopLoading();
        showConnectionPanel("连接电脑", "先填写电脑端地址。", "", false);
    }

    private class JsBridge {
        @JavascriptInterface
        public void changeServer() {
            runOnUiThread(new Runnable() {
                @Override public void run() { askUrl(current()); }
            });
        }

        @JavascriptInterface
        public boolean backgroundEnabled() {
            return BackgroundConnection.running;
        }

        @JavascriptInterface
        public void setBackground(boolean enabled, String pageOrigin, String token) {
            runOnUiThread(new Runnable() {
                @Override public void run() { setBackgroundLink(enabled, pageOrigin, token); }
            });
        }

        private void setBackgroundLink(boolean enabled, String pageOrigin, String token) {
            if (!sameOrigin(current(), pageOrigin) || !sameOrigin(current(), web.getUrl())) return;
            if (!enabled) {
                stopBackgroundLink();
                return;
            }
            if (!resumed || token == null || !BackgroundConnection.isValidToken(token)) return;
            try {
                Intent intent = BackgroundConnection.connectIntent(MainActivity.this, origin(current()), token);
                if (Build.VERSION.SDK_INT >= 26) startForegroundService(intent);
                else startService(intent);
                if (Build.VERSION.SDK_INT >= 33 &&
                        checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                    requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, 2);
                }
            } catch (RuntimeException failure) {
                Toast.makeText(MainActivity.this, "系统未能启动后台连接", Toast.LENGTH_SHORT).show();
            }
        }

        @JavascriptInterface
        public String getServer() {
            return current();
        }
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK && connectionPanel.getVisibility() == View.GONE && web.canGoBack()) {
            web.goBack();
            return true;
        }
        if (keyCode == KeyEvent.KEYCODE_MENU) {
            askUrl(current());
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }
}
