package com.aaw.remotepc;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.Network;
import android.os.Build;
import android.os.IBinder;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

public final class BackgroundConnection extends Service {
    private static final String CHANNEL = "rpc-background";
    private static final int NOTIFICATION_ID = 213;
    private static final String CONNECT = "com.aaw.remotepc.background.CONNECT";
    private static final String STOP = "com.aaw.remotepc.background.STOP";
    /** 严格的 UUID 形式：8-4-4-4-12 十六进制。原来只校验长度与字符集，任意 36 位串都能过。 */
    private static final java.util.regex.Pattern UUID_PATTERN = java.util.regex.Pattern.compile(
            "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$");

    private volatile Session active;
    private ConnectivityManager connectivity;
    private final ConnectivityManager.NetworkCallback callback = new ConnectivityManager.NetworkCallback() {
        @Override public void onAvailable(Network network) { interruptRead(); }
        @Override public void onLost(Network network) { interruptRead(); }
    };
    private boolean monitoringNetwork;
    static volatile boolean running;

    static Intent connectIntent(Context context, String origin, String token) {
        return new Intent(context, BackgroundConnection.class).setAction(CONNECT)
                .putExtra("origin", origin).putExtra("token", token);
    }

    /** 严格的 UUID 校验，供 MainActivity 与自身共用。 */
    static boolean isValidToken(String token) {
        return token != null && UUID_PATTERN.matcher(token).matches();
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || !CONNECT.equals(intent.getAction())) {
            stopSelf();
            return START_NOT_STICKY;
        }
        String origin = intent.getStringExtra("origin");
        String token = intent.getStringExtra("token");
        if (origin == null || token == null || !UUID_PATTERN.matcher(token).matches()) {
            stopSelf();
            return START_NOT_STICKY;
        }
        Session previous = active;
        if (previous != null && previous.origin.equals(origin) && previous.token.equals(token)) {
            previous.startId = startId;
            return START_NOT_STICKY;
        }
        startForeground(NOTIFICATION_ID, notification("正在连接电脑"));
        running = true;
        if (!monitoringNetwork) {
            connectivity = getSystemService(ConnectivityManager.class);
            try {
                connectivity.registerDefaultNetworkCallback(callback);
                monitoringNetwork = true;
            } catch (RuntimeException ignored) { /* The HTTP loop also handles network changes. */ }
        }
        Session session = new Session(origin, token, startId);
        active = session;
        closeRequest(previous);
        new Thread(new Runnable() {
            @Override public void run() { maintainConnection(session); }
        }, "remote-pc-background").start();
        return START_NOT_STICKY;
    }

    private Notification notification(String status) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT >= 26) {
            manager.createNotificationChannel(new NotificationChannel(CHANNEL, "远程连接", NotificationManager.IMPORTANCE_LOW));
        }
        PendingIntent open = PendingIntent.getActivity(this, 0, new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        PendingIntent stop = PendingIntent.getService(this, 1,
                new Intent(this, BackgroundConnection.class).setAction(STOP), PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
                ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this);
        return builder.setSmallIcon(android.R.drawable.ic_menu_view)
                .setContentTitle("Agent 遥控台")
                .setContentText(status)
                .setContentIntent(open)
                .setOnlyAlertOnce(true)
                .setOngoing(true)
                .addAction(new Notification.Action.Builder(null, "停止后台连接", stop).build())
                .build();
    }

    private void publish(Session session, String status) {
        if (active != session || status.equals(session.status)) return;
        session.status = status;
        getSystemService(NotificationManager.class).notify(NOTIFICATION_ID, notification(status));
    }

    private void maintainConnection(Session session) {
        long cursor = -1;
        long retryDelay = 1000;
        while (active == session) {
            HttpURLConnection request = null;
            try {
                URL url = new URL(session.origin + "/api/activity?summary=1&wait=" + (cursor < 0 ? "0" : "1") + "&after=" + cursor);
                request = (HttpURLConnection) url.openConnection();
                request.setInstanceFollowRedirects(false);
                request.setConnectTimeout(5500);
                request.setReadTimeout(22000);
                request.setRequestProperty("Authorization", "Bearer " + session.token);
                request.setRequestProperty("Accept", "application/json");
                session.request = request;
                if (active != session) break;
                int code = request.getResponseCode();
                if (code == 401) {
                    // 令牌已失效：清掉 running 标志，否则前端仍会显示「后台连接中」，
                    // 用户点「关闭后台连接」也没反应（服务其实已经死了）。
                    running = false;
                    stopSelfResult(session.startId);
                    return;
                }
                if (code != HttpURLConnection.HTTP_OK) throw new IOException("HTTP " + code);
                try (InputStream input = request.getInputStream()) {
                    JSONObject data = new JSONObject(readJson(input));
                    cursor = data.getLong("next");
                    retryDelay = 1000;
                    int pending = data.optJSONArray("pending") == null ? 0 : data.getJSONArray("pending").length();
                    publish(session, pending == 0 ? "后台连接中" : "电脑上有任务等待确认");
                }
            } catch (Exception problem) {
                if (active != session) return;
                publish(session, "连接中断，正在重连");
                try { Thread.sleep(retryDelay); }
                catch (InterruptedException ignored) { Thread.currentThread().interrupt(); return; }
                retryDelay = Math.min(8000, retryDelay * 2);
            } finally {
                session.request = null;
                if (request != null) request.disconnect();
            }
        }
    }

    private static String readJson(InputStream input) throws IOException {
        ByteArrayOutputStream body = new ByteArrayOutputStream();
        byte[] buffer = new byte[4096];
        int count;
        while ((count = input.read(buffer)) >= 0) {
            if (body.size() + count > 8 * 1024 * 1024) throw new IOException("Activity response too large");
            body.write(buffer, 0, count);
        }
        return new String(body.toByteArray(), StandardCharsets.UTF_8);
    }

    private void interruptRead() { closeRequest(active); }

    private static void closeRequest(Session session) {
        HttpURLConnection request = session == null ? null : session.request;
        if (request != null) new Thread(new Runnable() {
            @Override public void run() { request.disconnect(); }
        }, "remote-pc-background-close").start();
    }

    @Override public void onDestroy() {
        Session previous = active;
        active = null;
        running = false;
        closeRequest(previous);
        if (monitoringNetwork) connectivity.unregisterNetworkCallback(callback);
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    private static final class Session {
        final String origin, token;
        String status = "";
        volatile HttpURLConnection request;
        volatile int startId;
        Session(String origin, String token, int startId) {
            this.origin = origin;
            this.token = token;
            this.startId = startId;
        }
    }
}
