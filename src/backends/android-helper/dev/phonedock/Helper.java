package dev.phonedock;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityWindowInfo;
import android.content.res.AssetManager;
import android.content.res.Resources;
import android.content.res.XmlResourceParser;
import android.graphics.Point;
import android.graphics.Rect;
import android.view.Display;
import android.view.accessibility.AccessibilityNodeInfo;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import org.xmlpull.v1.XmlPullParser;

/** PhoneDock's on-device helper, run with app_process from /data/local/tmp (never installed as an app).
 *  ui [idleExitSec]   persistent; reads one command per line on stdin:
 *    dump <quietMs> <timeoutMs> [all] →"PDOK <bytes> <idle 0|1> <msSinceLastEvent>\n<xml>" or "PDERR <message>\n".
 *        The XML is the platform uiautomator.jar's (same as `uiautomator dump`), one top-level <node> per dumped
 *        window: the window with input focus and the top application window (getWindows(), interactive windows
 *        retrieved), then <pd-hints> (fields showing their hint) and <pd-windows> (every window on the default
 *        display: type, layer, focus, bounds, package, title, the index of its dumped root, a few texts).
 *    in <seq> <verb> <args…>     → "PDIN <seq> <sent|notsent|unknown> <ms> [detail]\n". Input injected through
 *        the input manager (UiAutomation if refused), each command exactly once: tap x y | dtap x y | press x y ms | swipe x1 y1 x2 y2 ms holdMs |
 *        down x y | move x y | up x y (one live finger, as a person drags it: a DOWN while one is down lifts that one first;
 *        an UP with none down is notsent) |
 *        key <KEYCODE_…|number> | text <base64 utf-8> (characters the virtual keyboard map can type; else notsent).
 *        notsent = nothing was injected; unknown = an injection failed after the first was attempted.
 *    Dumps and inputs run on separate threads (an input never waits behind a dump's quiet wait); replies to inputs
 *    are matched by <seq>, dump replies come in order.
 *  labels <apk>...    one-shot: prints "<apk>\t<label>" per APK (empty label when unknown).
 *  clip get           one-shot: prints "PDCLIP <base64 utf-8>" (the primary clip's text), or "PDCLIP -" when the
 *                     clipboard is empty or holds no text; "PDERR <message>" (exit 1) when it can't be read.
 *  clip set           one-shot: reads one line of base64 utf-8 from stdin, makes it the primary clip, prints
 *                     "PDCLIP ok"; "PDERR <message>" (exit 1) when it can't. No UiAutomation connection: these work
 *                     while the ui session (or anyone else's UiAutomation client) is running.
 *  audio [raise]      persistent, until stdin closes: what the device plays, as "PDAUDIO <rate> <channels>\n" and then
 *                     raw interleaved s16le PCM, or "PDERR <message>" (exit 1; exit 3: Android 10 or older). While it
 *                     runs the device's own speaker is silent. Nothing is written while nothing plays. "raise": put the
 *                     media volume of this route (not the speaker's) at its maximum. */
public final class Helper {
  private static final String ANDROID_NS = "http://schemas.android.com/apk/res/android";
  private static final int ATTR_LABEL = 0x01010001; // android.R.attr.label
  private static volatile long lastCommand = System.currentTimeMillis();
  private static final Object OUT_LOCK = new Object();
  private static OutputStream out;
  private static UiAutomation ua;
  private static Method inject3;          // injectInputEvent(InputEvent, boolean sync, boolean waitForAnimations), API 34+
  // The input manager's own injectInputEvent(InputEvent, int mode), as `cmd input` and scrcpy use it (the shell uid
  // holds INJECT_EVENTS; app_process code is not subject to hidden-API checks). UiAutomation's injection also syncs
  // window transactions before each DOWN and after each UP, which cost ~8 ms per event on the emulator, so it is
  // only the fallback.
  private static Object im;
  private static Method imInject;
  private static final int MODE_ASYNC = 0, MODE_WAIT_FOR_FINISH = 2;
  private static final long[] lastEvent = { 0 };

  public static void main(String[] args) throws Throwable {
    String mode = args.length > 0 ? args[0] : "";
    if (mode.equals("labels")) { labels(args); return; }
    if (mode.equals("ui")) { ui(args.length > 1 ? Integer.parseInt(args[1]) : 30); return; }
    if (mode.equals("clip")) { clip(args.length > 1 ? args[1] : ""); return; }
    if (mode.equals("audio")) { audio(args.length > 1 && args[1].equals("raise")); return; }
    System.err.println("usage: ui [idleExitSec] | labels <apk>... | clip get|set | audio [raise]");
    System.exit(2);
  }

  // ── labels ──────────────────────────────────────────────────────────────────
  private static void labels(String[] args) {
    Resources sys = Resources.getSystem();
    StringBuilder sb = new StringBuilder();
    for (int i = 1; i < args.length; i++) {
      String label = "";
      try { label = labelOf(args[i], sys); } catch (Throwable t) { /* unknown */ }
      sb.append(args[i]).append('\t').append(label.replace('\t', ' ').replace('\n', ' ').replace('\r', ' ')).append('\n');
    }
    System.out.print(sb);
    System.out.flush();
  }

  private static String labelOf(String apk, Resources sys) throws Exception {
    AssetManager am = AssetManager.class.getDeclaredConstructor().newInstance();
    try {
      int cookie = (Integer) AssetManager.class.getMethod("addAssetPath", String.class).invoke(am, apk);
      if (cookie == 0) return "";
      Resources res = new Resources(am, sys.getDisplayMetrics(), sys.getConfiguration());
      XmlResourceParser p = am.openXmlResourceParser(cookie, "AndroidManifest.xml");
      try {
        for (int ev = p.next(); ev != XmlPullParser.END_DOCUMENT; ev = p.next()) {
          if (ev != XmlPullParser.START_TAG || !"application".equals(p.getName())) continue;
          for (int i = 0; i < p.getAttributeCount(); i++) {
            if (p.getAttributeNameResource(i) != ATTR_LABEL && !"label".equals(p.getAttributeName(i))) continue;
            int id = p.getAttributeResourceValue(i, 0);
            if (id != 0) { CharSequence cs = res.getText(id); return cs == null ? "" : cs.toString(); }
            String v = p.getAttributeValue(i);
            return v == null ? "" : v;
          }
          return "";
        }
      } finally { p.close(); }
    } finally { am.close(); }
    return "";
  }

  // ── ui ──────────────────────────────────────────────────────────────────────
  private static void ui(final int idleExitSec) throws Throwable {
    out = new FileOutputStream(FileDescriptor.out);
    Class<?> wc = Class.forName("com.android.uiautomator.core.UiAutomationShellWrapper");
    Object wrapper = wc.getDeclaredConstructor().newInstance();
    wc.getMethod("connect").invoke(wrapper);
    ExecutorService dumps = Executors.newSingleThreadExecutor();
    ExecutorService inputs = Executors.newSingleThreadExecutor();
    try {
      try { wc.getMethod("setCompressedLayoutHierarchy", boolean.class).invoke(wrapper, false); } catch (NoSuchMethodException e) { /* old */ }
      ua = (UiAutomation) wc.getMethod("getUiAutomation").invoke(wrapper);
      // Track accessibility events ourselves: the quiet wait must see every event (all types), and it must not
      // depend on UiAutomation.waitForIdle, which only counts events delivered to a listener on newer releases.
      // getWindows() needs the interactive windows flag.
      try {
        AccessibilityServiceInfo info = ua.getServiceInfo();
        info.eventTypes = AccessibilityEvent.TYPES_ALL_MASK;
        info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
        ua.setServiceInfo(info);
      } catch (Throwable t) { /* keep the defaults */ }
      try { inject3 = UiAutomation.class.getMethod("injectInputEvent", InputEvent.class, boolean.class, boolean.class); } catch (Throwable t) { inject3 = null; }
      try {
        Class<?> c;
        try { c = Class.forName("android.hardware.input.InputManagerGlobal"); }   // API 34+
        catch (ClassNotFoundException e) { c = Class.forName("android.hardware.input.InputManager"); }
        Method m = c.getMethod("injectInputEvent", InputEvent.class, int.class);
        im = c.getMethod("getInstance").invoke(null);
        imInject = im != null ? m : null;
      } catch (Throwable t) { im = null; imInject = null; }
      lastEvent[0] = SystemClock.uptimeMillis();
      ua.setOnAccessibilityEventListener(e -> {
        synchronized (lastEvent) { lastEvent[0] = SystemClock.uptimeMillis(); lastEvent.notifyAll(); }
      });
      Method dumpM = null;
      for (Method m : Class.forName("com.android.uiautomator.core.AccessibilityNodeInfoDumper").getMethods()) {
        if (m.getName().equals("dumpWindowToFile") && m.getParameterTypes().length == 5) dumpM = m;
      }
      if (dumpM == null) throw new IllegalStateException("AccessibilityNodeInfoDumper.dumpWindowToFile not found");
      final Method dump = dumpM;
      // Safety net: exit when nobody has asked for a while, even if the host side never closes stdin.
      Thread watchdog = new Thread(() -> {
        while (true) {
          try { Thread.sleep(1000); } catch (InterruptedException e) { return; }
          if (System.currentTimeMillis() - lastCommand > idleExitSec * 1000L) { System.exit(0); }
        }
      });
      watchdog.setDaemon(true);
      watchdog.start();
      final File tmp = new File("/data/local/tmp/phonedock-ui-" + android.os.Process.myPid() + ".xml");
      write("PDREADY\n".getBytes(StandardCharsets.UTF_8));
      BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
      String line;
      while ((line = in.readLine()) != null) {
        lastCommand = System.currentTimeMillis();
        final String[] a = line.trim().split("\\s+");
        if (a.length > 0 && a[0].equals("dump")) {
          final long quiet = a.length > 1 ? Long.parseLong(a[1]) : 1000, timeout = a.length > 2 ? Long.parseLong(a[2]) : 10000;
          final boolean every = a.length > 3 && a[3].equals("all");   // diagnostics: dump every window
          dumps.execute(() -> doDump(dump, tmp, quiet, timeout, every));
        } else if (a.length > 2 && a[0].equals("in")) {
          inputs.execute(() -> doInput(a));
        } else {
          write("PDERR unknown command\n".getBytes(StandardCharsets.UTF_8));
        }
      }
      // stdin closed: the host has gone. Inputs it queued and we never started are not sent at all.
      inputs.shutdownNow();
      dumps.shutdown();
      inputs.awaitTermination(5, TimeUnit.SECONDS);
      dumps.awaitTermination(5, TimeUnit.SECONDS);
    } finally {
      try { wc.getMethod("disconnect").invoke(wrapper); } catch (Throwable t) { /* exiting */ }
    }
    System.exit(0);
  }

  private static void doDump(Method dump, File tmp, long quiet, long timeout, boolean every) {
    try {
      boolean idle = waitQuiet(quiet, timeout);
      long sinceEvent;
      synchronized (lastEvent) { sinceEvent = SystemClock.uptimeMillis() - lastEvent[0]; }
      clearCache(ua);
      int rotation = 0, width = 0, height = 0;
      try {
        Class<?> dmg = Class.forName("android.hardware.display.DisplayManagerGlobal");
        Object g = dmg.getMethod("getInstance").invoke(null);
        Display d = (Display) dmg.getMethod("getRealDisplay", int.class).invoke(g, Display.DEFAULT_DISPLAY);
        Point size = new Point(); d.getRealSize(size);
        rotation = d.getRotation(); width = size.x; height = size.y;
      } catch (Throwable t) { /* rotation 0 */ }
      List<AccessibilityNodeInfo> roots = new ArrayList<>();
      StringBuilder wins = new StringBuilder();
      try { describeWindows(roots, wins, every); } catch (Throwable t) { roots.clear(); wins.setLength(0); }
      if (roots.isEmpty()) {
        AccessibilityNodeInfo r = ua.getRootInActiveWindow();
        if (r == null) { write("PDERR null root node\n".getBytes(StandardCharsets.UTF_8)); return; }
        roots.add(r);
        wins.setLength(0);   // without window roots the list can't say which root is which
      }
      String head = null; StringBuilder body = new StringBuilder(); StringBuilder hints = new StringBuilder("<pd-hints>");
      int got = 0;
      for (AccessibilityNodeInfo r : roots) {
        String s = "";
        try {
          dump.invoke(null, r, tmp, rotation, width, height);
          s = new String(readAll(tmp), StandardCharsets.UTF_8);
        } catch (Throwable t) { if (roots.size() == 1) throw t; }
        tmp.delete();
        int open = s.indexOf("<hierarchy"), openEnd = open < 0 ? -1 : s.indexOf('>', open), close = s.lastIndexOf("</hierarchy>");
        // one top-level <node> per root, always: the window list refers to roots by position
        if (open < 0 || openEnd < 0 || close < openEnd) { body.append("<node index=\"0\" bounds=\"[0,0][0,0]\"/>"); continue; }
        if (head == null) head = s.substring(0, openEnd + 1);
        body.append(s, openEnd + 1, close);
        collectHints(r, hints, 0);
        got++;
      }
      if (head == null || got == 0) { write("PDERR empty dump\n".getBytes(StandardCharsets.UTF_8)); return; }
      hints.append("</pd-hints>");
      String xmlStr = head + body + hints + (wins.length() > 0 ? "<pd-windows>" + wins + "</pd-windows>" : "") + "</hierarchy>";
      byte[] xml = xmlStr.getBytes(StandardCharsets.UTF_8);
      ByteArrayOutputStream msg = new ByteArrayOutputStream(xml.length + 32);
      msg.write(("PDOK " + xml.length + " " + (idle ? 1 : 0) + " " + sinceEvent + "\n").getBytes(StandardCharsets.UTF_8));
      msg.write(xml);
      write(msg.toByteArray());
    } catch (Throwable t) {
      Throwable c = t.getCause() != null ? t.getCause() : t;
      try { write(("PDERR " + String.valueOf(c).replace('\n', ' ') + "\n").getBytes(StandardCharsets.UTF_8)); } catch (Throwable t2) { /* host gone */ }
    }
  }

  /** Every window of the default display as <pd-window/> (top layer first), and the roots to dump: the window with
   *  input focus (unless it is the keyboard), the active one, and the top application window (not picture-in-picture).
   *  The host decides which of them is the screen the user is using. */
  private static void describeWindows(List<AccessibilityNodeInfo> roots, StringBuilder sb, boolean every) {
    List<AccessibilityWindowInfo> all = ua.getWindows();
    if (all == null || all.isEmpty()) return;
    List<AccessibilityWindowInfo> ws = new ArrayList<>(all);
    Collections.sort(ws, (p, q) -> Integer.compare(q.getLayer(), p.getLayer()));
    AccessibilityWindowInfo focused = null, active = null, topApp = null;
    for (AccessibilityWindowInfo w : ws) {
      if (w.isFocused() && focused == null) focused = w;
      if (w.isActive() && active == null) active = w;
      if (w.getType() == AccessibilityWindowInfo.TYPE_APPLICATION && topApp == null && !pip(w)) topApp = w;
    }
    LinkedHashSet<AccessibilityWindowInfo> pick = new LinkedHashSet<>();
    if (focused != null && focused.getType() != AccessibilityWindowInfo.TYPE_INPUT_METHOD) pick.add(focused);
    if (active != null && active.getType() != AccessibilityWindowInfo.TYPE_INPUT_METHOD) pick.add(active);
    if (topApp != null) pick.add(topApp);
    List<AccessibilityWindowInfo> order = new ArrayList<>(pick);
    for (AccessibilityWindowInfo w : ws) {
      AccessibilityNodeInfo root = null;
      try { root = w.getRoot(); } catch (Throwable t) { /* gone */ }
      int rootIdx = -1;
      if (root != null && (every || order.contains(w))) { rootIdx = roots.size(); roots.add(root); }
      Rect b = new Rect(); w.getBoundsInScreen(b);
      sb.append("<pd-window id=\"").append(w.getId()).append("\" type=\"").append(typeName(w.getType()))
        .append("\" layer=\"").append(w.getLayer()).append('"');
      if (w.isFocused()) sb.append(" focused=\"1\"");
      if (w.isActive()) sb.append(" active=\"1\"");
      if (pip(w)) sb.append(" pip=\"1\"");
      sb.append(" bounds=\"[").append(b.left).append(',').append(b.top).append("][").append(b.right).append(',').append(b.bottom).append("]\"");
      if (root != null && root.getPackageName() != null) sb.append(" pkg=\"").append(esc(root.getPackageName().toString())).append('"');
      if (android.os.Build.VERSION.SDK_INT >= 24 && w.getTitle() != null) sb.append(" title=\"").append(esc(w.getTitle().toString())).append('"');
      if (rootIdx >= 0) sb.append(" root=\"").append(rootIdx).append('"');
      // SystemUI's notification shade window: it also hosts heads-up notifications, and its tree then still holds the
      // collapsed quick settings (qs_frame, expanded_qs_scroll_view) marked visible. Its texts come from the
      // notification stack only, inside the window's bounds (the heads-up card), never from the tiles.
      AccessibilityNodeInfo textRoot = root;
      if (root != null && w.getType() == AccessibilityWindowInfo.TYPE_SYSTEM && root.getPackageName() != null) {
        String pkg = root.getPackageName().toString();
        AccessibilityNodeInfo stack = firstById(root, pkg + ":id/notification_stack_scroller");
        if (stack != null || firstById(root, pkg + ":id/qs_frame") != null) { sb.append(" shade=\"1\""); textRoot = stack; }
      }
      sb.append('>');
      // what a system window (notification, heads-up, dialog, panel) says, for the host's compact summary
      if (textRoot != null && w.getType() != AccessibilityWindowInfo.TYPE_APPLICATION && w.getType() != AccessibilityWindowInfo.TYPE_INPUT_METHOD) {
        for (String t : texts(textRoot, 6, b)) sb.append("<t>").append(esc(t)).append("</t>");
      }
      sb.append("</pd-window>");
    }
  }

  private static boolean pip(AccessibilityWindowInfo w) {
    try { return android.os.Build.VERSION.SDK_INT >= 26 && w.isInPictureInPictureMode(); } catch (Throwable t) { return false; }
  }

  private static String typeName(int t) {
    switch (t) {
      case AccessibilityWindowInfo.TYPE_APPLICATION: return "app";
      case AccessibilityWindowInfo.TYPE_INPUT_METHOD: return "ime";
      case AccessibilityWindowInfo.TYPE_SYSTEM: return "system";
      case AccessibilityWindowInfo.TYPE_ACCESSIBILITY_OVERLAY: return "a11y";
      case AccessibilityWindowInfo.TYPE_SPLIT_SCREEN_DIVIDER: return "divider";
      default: return "other";
    }
  }

  private static AccessibilityNodeInfo firstById(AccessibilityNodeInfo root, String id) {
    try {
      List<AccessibilityNodeInfo> l = root.findAccessibilityNodeInfosByViewId(id);
      return l == null || l.isEmpty() ? null : l.get(0);
    } catch (Throwable t) { return null; }
  }

  /** Up to `max` distinct visible texts of a window inside `within`, in tree order: node texts, or content
   *  descriptions when no node has text. */
  private static List<String> texts(AccessibilityNodeInfo root, int max, Rect within) {
    List<String> outList = texts(root, max, within, false);
    return outList.isEmpty() ? texts(root, max, within, true) : outList;
  }

  private static List<String> texts(AccessibilityNodeInfo root, int max, Rect within, boolean desc) {
    List<String> outList = new ArrayList<>();
    ArrayDeque<AccessibilityNodeInfo> q = new ArrayDeque<>();
    q.add(root);
    int seen = 0;
    Rect r = new Rect();
    while (!q.isEmpty() && outList.size() < max && seen < 300) {
      AccessibilityNodeInfo n = q.removeFirst(); seen++;
      if (n == null) continue;
      n.getBoundsInScreen(r);
      if (n.isVisibleToUser() && Rect.intersects(r, within)) {
        CharSequence cs = desc ? n.getContentDescription() : n.getText();
        if (cs != null) {
          String s = cs.toString().replace('\n', ' ').trim();
          if (s.length() > 80) s = s.substring(0, 79) + "…";
          if (!s.isEmpty() && !outList.contains(s)) outList.add(s);
        }
      }
      for (int i = 0; i < n.getChildCount(); i++) q.add(n.getChild(i));
    }
    return outList;
  }

  private static String esc(String s) {
    StringBuilder b = new StringBuilder(s.length());
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      switch (c) {
        case '&': b.append("&amp;"); break;
        case '<': b.append("&lt;"); break;
        case '>': b.append("&gt;"); break;
        case '"': b.append("&quot;"); break;
        default: if (c >= 0x20 || c == '\t') b.append(c); else b.append(' ');
      }
    }
    return b.toString();
  }

  // ── audio ───────────────────────────────────────────────────────────────────
  private static final int AUDIO_RATE = 48000, AUDIO_CHANNELS = 2;
  private static final int AUDIO_CHUNK = AUDIO_RATE / 100 * AUDIO_CHANNELS * 2;   // 10 ms
  /** Room for a stalled connection to catch up; what doesn't fit is dropped by Android, so sound never lags by more. */
  private static final int AUDIO_BUFFER = AUDIO_CHUNK * 20;
  /** Exact silence longer than this isn't sent (a paused player still "plays" zeros). */
  private static final int AUDIO_SILENT_CHUNKS = 50;

  /** Held while something on the phone is changed for a moment (a trial volume step, a window in front), so that the
   *  process never ends with it left that way: leave through exitAudio(). */
  private static final Object UNDO = new Object();
  private static void exitAudio(int code) { synchronized (UNDO) { Runtime.getRuntime().halt(code); } }

  /** The shell's own identity. A process started with app_process has no app, and AudioRecord needs a package that
   *  belongs to its uid. */
  private static final class ShellContext extends android.content.ContextWrapper {
    ShellContext(android.content.Context base) { super(base); }
    @Override public String getPackageName() { return SHELL_PACKAGE; }
    @Override public String getOpPackageName() { return SHELL_PACKAGE; }
    @Override public android.content.Context getApplicationContext() { return this; }
    @Override public android.content.AttributionSource getAttributionSource() {   // API 31+
      return new android.content.AttributionSource.Builder(android.os.Process.myUid()).setPackageName(SHELL_PACKAGE).build();
    }
  }

  /** A context as the shell package, also set as this process's application (AudioRecord asks for that one on Android
   *  11, and some vendor builds do on any version). */
  private static android.content.Context shellContext() throws Exception {
    Class<?> at = Class.forName("android.app.ActivityThread");
    java.lang.reflect.Constructor<?> make = at.getDeclaredConstructor();
    make.setAccessible(true);
    Object thread = make.newInstance();
    setField(at, "sCurrentActivityThread", null, thread);
    setField(at, "mSystemThread", thread, true);
    android.content.Context ctx = new ShellContext((android.content.Context) at.getMethod("getSystemContext").invoke(thread));
    android.app.Application app = new android.app.Application();
    setField(android.content.ContextWrapper.class, "mBase", app, ctx);
    setField(at, "mInitialApplication", thread, app);
    return ctx;
  }

  private static void setField(Class<?> c, String name, Object on, Object value) throws Exception {
    java.lang.reflect.Field f = c.getDeclaredField(name);
    f.setAccessible(true);
    f.set(on, value);
  }

  /** Records REMOTE_SUBMIX: Android sends what it would play to this process instead of the speaker. The shell user may
   *  (CAPTURE_AUDIO_OUTPUT) since Android 11, and apps can't opt out of it as they can of playback capture. */
  private static android.media.AudioRecord startAudio(android.content.Context ctx) throws Exception {
    android.media.AudioRecord.Builder b = new android.media.AudioRecord.Builder();
    if (android.os.Build.VERSION.SDK_INT >= 31) b.setContext(ctx);
    android.media.AudioRecord rec = b.setAudioSource(android.media.MediaRecorder.AudioSource.REMOTE_SUBMIX)
      .setAudioFormat(new android.media.AudioFormat.Builder().setEncoding(android.media.AudioFormat.ENCODING_PCM_16BIT)
        .setSampleRate(AUDIO_RATE).setChannelMask(android.media.AudioFormat.CHANNEL_IN_STEREO).build())
      .setBufferSizeInBytes(AUDIO_BUFFER).build();
    rec.startRecording();
    if (rec.getRecordingState() != android.media.AudioRecord.RECORDSTATE_RECORDING) {
      rec.release();
      throw new IllegalStateException("recording did not start");
    }
    return rec;
  }

  /** Android keeps a media volume per output. The submix's starts at the default (5 of 15: 32 dB down), far too quiet to
   *  listen to, so the first capture on a device puts it at the maximum. Never the speaker's: setStreamVolume goes to
   *  whichever output AudioService believes is in use, and on Android 16 that was still the speaker after media had
   *  moved to the submix. Android 14+ can name the output instead, as long as it isn't in use yet: call this before
   *  recording there, and after it on older versions. */
  private static void raiseSubmixVolume(android.content.Context ctx) {
    try {
      final int music = android.media.AudioManager.STREAM_MUSIC;
      android.media.AudioManager am = android.media.AudioManager.class.getConstructor(android.content.Context.class).newInstance(ctx);
      int max = am.getStreamMaxVolume(music);
      if (android.os.Build.VERSION.SDK_INT >= 34) {
        Class<?> vi = Class.forName("android.media.VolumeInfo"), vb = Class.forName("android.media.VolumeInfo$Builder"), dev = Class.forName("android.media.AudioDeviceAttributes");
        Object b = vb.getConstructor(int.class).newInstance(music);
        vb.getMethod("setMinVolumeIndex", int.class).invoke(b, 0);
        vb.getMethod("setMaxVolumeIndex", int.class).invoke(b, max);
        vb.getMethod("setVolumeIndex", int.class).invoke(b, max);
        Object submix = dev.getConstructor(int.class, String.class).newInstance(0x8000 /* AudioSystem.DEVICE_OUT_REMOTE_SUBMIX */, "0");
        Class<?> dvm = Class.forName("android.media.AudioDeviceVolumeManager");
        dvm.getMethod("setDeviceVolume", vi, dev).invoke(dvm.getConstructor(android.content.Context.class).newInstance(ctx), vb.getMethod("build").invoke(b), submix);
        return;
      }
      // Older: one step first, once the route has settled, and the rest only if Android filed that step under the submix.
      // Then step by step, each from where the last one ended: a call answered meanwhile moves media to another output.
      Thread.sleep(1000);
      synchronized (UNDO) {
        int was = am.getStreamVolume(music), step = was < max ? was + 1 : was - 1;
        am.setStreamVolume(music, step, 0);
        boolean onSubmix = false;
        try {
          Thread.sleep(1000);   // AudioService writes the setting half a second later
          onSubmix = sh("settings get system volume_music_remote_submix").trim().equals(String.valueOf(step));
        } finally { if (!onSubmix) am.setStreamVolume(music, was, 0); }
        if (!onSubmix) System.err.println("volume: not raised, media volume isn't the submix's");
        else for (int v = step; v < max && am.getStreamVolume(music) == v; v++) am.setStreamVolume(music, v + 1, 0);
      }
    } catch (Throwable t) {
      System.err.println("volume: " + (t instanceof InvocationTargetException ? t.getCause() : t));
    }
  }

  private static String sh(String cmd) throws Exception {
    Process p = new ProcessBuilder("sh", "-c", cmd).redirectErrorStream(true).start();
    p.getOutputStream().close();
    ByteArrayOutputStream o = new ByteArrayOutputStream();
    byte[] b = new byte[1024];
    for (int n; (n = p.getInputStream().read(b)) > 0; ) o.write(b, 0, n);
    p.waitFor();
    return o.toString("UTF-8");
  }

  /** Android 11 lets only a uid with an activity in front start recording (it may go on afterwards), so one of the shell
   *  package's own activities is shown for that moment, as scrcpy does. */
  private static android.media.AudioRecord startAudioInFront(android.content.Context ctx) throws Exception {
    try { return startAudio(ctx); } catch (Exception e) { /* not in front */ }
    synchronized (UNDO) {
      try {
        sh("am start -n com.android.shell/.HeapDumpActivity");
        for (int i = 0; ; i++) {
          try { return startAudio(ctx); }
          catch (Exception e) { if (i == 20) throw new IllegalStateException("Android 11 needs the phone unlocked to start sending sound"); }
          Thread.sleep(100);
        }
      } finally { sh("am force-stop com.android.shell"); }
    }
  }

  /** `audio` (see the class comment). */
  private static void audio(boolean raise) {
    if (android.os.Build.VERSION.SDK_INT < 30) { say("PDERR needs Android 11 or later"); System.exit(3); }
    // The host closes stdin (or goes away) to stop. Reading may be stuck in a write, so exit from here.
    Thread host = new Thread(() -> {
      try { while (System.in.read() >= 0) { /* nothing is sent */ } } catch (Throwable t) { /* gone */ }
      exitAudio(0);
    });
    host.setDaemon(true);
    host.start();
    try {
      android.os.Looper.prepareMainLooper();
      final android.content.Context ctx = shellContext();
      final boolean named = android.os.Build.VERSION.SDK_INT >= 34;
      if (raise && named) raiseSubmixVolume(ctx);
      android.media.AudioRecord rec = android.os.Build.VERSION.SDK_INT == 30 ? startAudioInFront(ctx) : startAudio(ctx);
      if (raise && !named) new Thread(() -> raiseSubmixVolume(ctx)).start();
      out = new FileOutputStream(FileDescriptor.out);
      out.write(("PDAUDIO " + AUDIO_RATE + " " + AUDIO_CHANNELS + "\n").getBytes(StandardCharsets.UTF_8));
      byte[] buf = new byte[AUDIO_CHUNK];
      int silent = 0;
      while (true) {
        int n = rec.read(buf, 0, buf.length);
        if (n <= 0) { System.err.println("AudioRecord.read: " + n); break; }   // audioserver restarted: the host starts again
        boolean zero = true;
        for (int i = 0; i < n && zero; i++) zero = buf[i] == 0;
        silent = zero ? silent + 1 : 0;
        if (silent <= AUDIO_SILENT_CHUNKS) out.write(buf, 0, n);
      }
    } catch (Throwable t) {
      Throwable c = t instanceof InvocationTargetException && t.getCause() != null ? t.getCause() : t;
      if (out == null) say("PDERR " + c); else System.err.println(c);
    }
    exitAudio(1);
  }

  // ── clipboard ───────────────────────────────────────────────────────────────
  private static final String SHELL_PACKAGE = "com.android.shell";
  /** SystemUI's clipboard overlay (Android 13+) stays hidden for clips the shell sets with this extra. */
  private static final String EXTRA_SUPPRESS_OVERLAY = "com.android.systemui.SUPPRESS_CLIPBOARD_OVERLAY";

  private static Object clipboardService() throws Exception {
    Object binder = Class.forName("android.os.ServiceManager").getMethod("getService", String.class).invoke(null, "clipboard");
    if (binder == null) throw new IllegalStateException("no clipboard service");
    return Class.forName("android.content.IClipboard$Stub").getMethod("asInterface", android.os.IBinder.class).invoke(null, binder);
  }

  /** Arguments for an IClipboard method whose first parameter is `first` (the clip, or the package for reads): the
   *  first String is the package (the shell's), later Strings null (attribution tag), ints 0 (user 0, the default
   *  device), booleans `flag`. null when a parameter has another type. */
  private static Object[] clipArgs(Class<?>[] p, Object first, boolean flag) {
    Object[] args = new Object[p.length];
    args[0] = first;
    boolean pkg = first instanceof String;
    for (int i = 1; i < p.length; i++) {
      if (p[i] == String.class) { args[i] = pkg ? null : SHELL_PACKAGE; pkg = true; }
      else if (p[i] == int.class) args[i] = 0;
      else if (p[i] == boolean.class) args[i] = flag;
      else return null;
    }
    return args;
  }

  private static String clipMethods(Object cb, String prefix) {
    StringBuilder seen = new StringBuilder();
    for (Method m : cb.getClass().getMethods()) {
      if (!m.getName().startsWith(prefix)) continue;
      seen.append(' ').append(m.getName()).append('(');
      for (Class<?> c : m.getParameterTypes()) seen.append(c.getSimpleName()).append(',');
      seen.append(')');
    }
    return seen.toString();
  }

  /** Sets the primary clip through the clipboard service as the shell user (as scrcpy does). Unlike `cmd clipboard`,
   *  which some vendor builds leave out, the service is always there. setPrimaryClip's parameters changed across
   *  releases ((clip, pkg), (clip, pkg, user), (clip, pkg, attributionTag, user), (clip, pkg, attributionTag, user,
   *  deviceId), and vendor variants such as vivo's with a trailing boolean), so the arguments follow whichever one
   *  this build has: the package first, null for the attribution tag, user 0, the default device, false. When none
   *  fits, the error lists what the build has. SystemUI's "copied" overlay (Android 13+) is kept off the screen, so
   *  it neither covers the app nor shows the text (an emoji being typed, a one-time code) in screenshots. */
  private static void setClipboard(String text) throws Exception {
    Object cb = clipboardService();
    android.content.ClipData clip = android.content.ClipData.newPlainText("PhoneDock", text);
    if (android.os.Build.VERSION.SDK_INT >= 24) {
      try {
        android.os.PersistableBundle extras = new android.os.PersistableBundle();
        extras.putBoolean(EXTRA_SUPPRESS_OVERLAY, true);
        clip.getDescription().setExtras(extras);
      } catch (Throwable t) { /* the overlay may show */ }
    }
    for (Method m : cb.getClass().getMethods()) {
      if (!m.getName().equals("setPrimaryClip")) continue;
      Class<?>[] p = m.getParameterTypes();
      if (p.length == 0 || p[0] != android.content.ClipData.class) continue;
      Object[] args = clipArgs(p, clip, false);   // vivo's Android 15 adds a trailing boolean
      if (args == null) continue;
      m.invoke(cb, args);
      return;
    }
    throw new NoSuchMethodException("IClipboard.setPrimaryClip; this build has:" + clipMethods(cb, "setPrimaryClip"));
  }

  /** The primary clip's text as the shell user (which may read the clipboard in the background, as scrcpy does), or
   *  null when it is empty or holds no text. getPrimaryClip's parameters changed like setPrimaryClip's ((pkg),
   *  (pkg, user), (pkg, attributionTag, user), (pkg, attributionTag, user, deviceId), vendor variants with a trailing
   *  boolean); the same rule fills them in. A vendor boolean is tried false, then true when that reads nothing. */
  private static String getClipboard() throws Exception {
    Object cb = clipboardService();
    for (Method m : cb.getClass().getMethods()) {
      if (!m.getName().equals("getPrimaryClip")) continue;
      Class<?>[] p = m.getParameterTypes();
      if (p.length == 0 || p[0] != String.class) continue;
      Object[] args = clipArgs(p, SHELL_PACKAGE, false);
      if (args == null) continue;
      Object clip = m.invoke(cb, args);
      boolean flag = false;
      for (Class<?> c : p) flag |= c == boolean.class;
      if (clip == null && flag) clip = m.invoke(cb, clipArgs(p, SHELL_PACKAGE, true));
      return clip instanceof android.content.ClipData ? clipText((android.content.ClipData) clip) : null;
    }
    throw new NoSuchMethodException("IClipboard.getPrimaryClip; this build has:" + clipMethods(cb, "getPrimaryClip"));
  }

  /** Every item's text (HTML items give their text; a URI-only item its URI), one per line, as a paste would put
   *  them in a text field. null: no item with text. */
  private static String clipText(android.content.ClipData clip) {
    StringBuilder sb = null;
    for (int i = 0; i < clip.getItemCount(); i++) {
      android.content.ClipData.Item it = clip.getItemAt(i);
      CharSequence t = it.getText();
      if (t == null && it.getHtmlText() != null) t = it.getHtmlText();
      if (t == null && it.getUri() != null) t = it.getUri().toString();
      if (t == null) continue;
      if (sb == null) sb = new StringBuilder(); else sb.append('\n');
      sb.append(t);
    }
    return sb == null ? null : sb.toString();
  }

  /** `clip get` / `clip set` (see the class comment). */
  private static void clip(String verb) {
    try {
      if (verb.equals("get")) {
        String text = getClipboard();
        say(text == null ? "PDCLIP -" : "PDCLIP " + android.util.Base64.encodeToString(text.getBytes(StandardCharsets.UTF_8), android.util.Base64.NO_WRAP));
      } else if (verb.equals("set")) {
        String line = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8)).readLine();
        if (line == null) throw new IllegalArgumentException("no text on stdin");
        setClipboard(new String(android.util.Base64.decode(line.trim(), android.util.Base64.DEFAULT), StandardCharsets.UTF_8));
        say("PDCLIP ok");
      } else {
        say("PDERR usage: clip get|set");
        System.exit(2);
      }
    } catch (Throwable t) {
      Throwable c = t instanceof InvocationTargetException && t.getCause() != null ? t.getCause() : t;
      say("PDERR " + String.valueOf(c).replace('\n', ' '));
      System.exit(1);
    }
  }

  private static void say(String s) { System.out.print(s + "\n"); System.out.flush(); }

  // ── input ───────────────────────────────────────────────────────────────────
  /** Counts injections: `tried` = calls that returned (true or false), `ok` = calls that returned true. */
  private static final class Sent { int tried, ok; }

  private static void doInput(String[] a) {
    String seq = a[1], verb = a[2];
    long t0 = SystemClock.uptimeMillis();
    Sent s = new Sent();
    String detail = "";
    try {
      switch (verb) {
        case "tap": { float x = f(a, 3), y = f(a, 4); tapAt(s, x, y); break; }
        case "dtap": { float x = f(a, 3), y = f(a, 4); tapAt(s, x, y); SystemClock.sleep(80); tapAt(s, x, y); break; }
        case "press": { float x = f(a, 3), y = f(a, 4); long ms = (long) f(a, 5); press(s, x, y, ms); break; }
        case "swipe": { swipe(s, f(a, 3), f(a, 4), f(a, 5), f(a, 6), (long) f(a, 7), a.length > 8 ? (long) f(a, 8) : 0); break; }
        case "down": { float x = f(a, 3), y = f(a, 4); fingerDown(s, x, y); break; }
        case "move": { float x = f(a, 3), y = f(a, 4); if (finger < 0) detail = "no finger down"; else { fingerX = x; fingerY = y; inject(s, touch(finger, MotionEvent.ACTION_MOVE, x, y), false); } break; }
        case "up": { float x = f(a, 3), y = f(a, 4); if (finger < 0) detail = "no finger down"; else { long d = finger; finger = -1; inject(s, touch(d, MotionEvent.ACTION_UP, x, y)); } break; }
        case "key": {
          int code = keyCode(a.length > 3 ? a[3] : "");
          if (code <= 0) { detail = "unknown key"; break; }
          long now = SystemClock.uptimeMillis();
          if (inject(s, new KeyEvent(now, now, KeyEvent.ACTION_DOWN, code, 0, 0, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD))) {
            now = SystemClock.uptimeMillis();
          }
          inject(s, new KeyEvent(now, now, KeyEvent.ACTION_UP, code, 0, 0, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD));
          break;
        }
        case "clip": {   // put text on the clipboard (the host then pastes it): how emoji and other non-key text go in
          String text = a.length > 3 ? new String(android.util.Base64.decode(a[3], android.util.Base64.DEFAULT), StandardCharsets.UTF_8) : "";
          setClipboard(text);   // throws when it can't: nothing was sent; no "copied" overlay
          s.tried++; s.ok++;
          break;
        }
        case "text": {
          String text = a.length > 3 ? new String(android.util.Base64.decode(a[3], android.util.Base64.DEFAULT), StandardCharsets.UTF_8) : "";
          KeyEvent[] evs = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD).getEvents(text.toCharArray());
          if (evs == null) { detail = "not typeable with key events"; break; }
          for (KeyEvent e : evs) {
            KeyEvent k = KeyEvent.changeTimeRepeat(e, SystemClock.uptimeMillis(), 0);
            k.setSource(InputDevice.SOURCE_KEYBOARD);
            if (!inject(s, k)) break;   // never type past a key that may not have gone in
          }
          break;
        }
        default: detail = "unknown input " + verb;
      }
    } catch (Throwable t) {
      Throwable c = t instanceof InvocationTargetException && t.getCause() != null ? t.getCause() : t;
      detail = String.valueOf(c).replace('\n', ' ');
    }
    String state = s.tried == 0 ? "notsent" : s.ok == s.tried ? "sent" : "unknown";
    try {
      write(("PDIN " + seq + " " + state + " " + (SystemClock.uptimeMillis() - t0) + (detail.isEmpty() ? "" : " " + detail) + "\n").getBytes(StandardCharsets.UTF_8));
    } catch (Throwable t) { /* host gone */ }
  }

  private static float f(String[] a, int i) {
    if (i >= a.length) throw new IllegalArgumentException("missing argument " + i);
    float v = Float.parseFloat(a[i]);
    if (Float.isNaN(v) || Float.isInfinite(v)) throw new IllegalArgumentException("bad number " + a[i]);
    return v;
  }

  private static int keyCode(String k) {
    if (k.matches("\\d+")) return Integer.parseInt(k);
    return KeyEvent.keyCodeFromString(k.startsWith("KEYCODE_") ? k : "KEYCODE_" + k);
  }

  private static MotionEvent touch(long down, int action, float x, float y) {
    MotionEvent e = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, x, y, action == MotionEvent.ACTION_UP ? 0f : 1f, 1f, 0, 1f, 1f, 0, 0);
    e.setSource(InputDevice.SOURCE_TOUCHSCREEN);
    return e;
  }

  /** The DOWN time of the live finger (`down`/`move`/`up`), -1 when none is down. Only the input thread touches it. */
  private static long finger = -1;
  private static float fingerX, fingerY;

  /** Puts the live finger down (lifting one left down first, so the app never sees two DOWNs in a row). */
  private static void fingerDown(Sent s, float x, float y) throws Exception {
    if (finger >= 0) { Sent ignore = new Sent(); inject(ignore, touch(finger, MotionEvent.ACTION_UP, fingerX, fingerY)); finger = -1; }
    long down = SystemClock.uptimeMillis();
    if (inject(s, touch(down, MotionEvent.ACTION_DOWN, x, y))) { finger = down; fingerX = x; fingerY = y; }
  }

  /** DOWN then UP at once, like `input tap`. The UP goes out even when the DOWN failed, so no finger stays down. */
  private static void tapAt(Sent s, float x, float y) throws Exception {
    long down = SystemClock.uptimeMillis();
    inject(s, touch(down, MotionEvent.ACTION_DOWN, x, y));
    inject(s, touch(down, MotionEvent.ACTION_UP, x, y));
  }

  private static void press(Sent s, float x, float y, long ms) throws Exception {
    long down = SystemClock.uptimeMillis();
    boolean ok = inject(s, touch(down, MotionEvent.ACTION_DOWN, x, y));
    if (ok) SystemClock.sleep(Math.max(0, ms));
    inject(s, touch(down, MotionEvent.ACTION_UP, x, y));
  }

  /** A drag over `ms` with a MOVE about every 16 ms (one per frame). holdMs > 0: the finger rests at the end before
   *  lifting, so the list stops where the finger stopped (no fling). The MOVEs are queued without waiting for each
   *  to be handled: a waited-for MOVE returns only once a frame has consumed it, which stretched a 600 ms drag past
   *  1 s on a busy emulator. DOWN, the MOVE after the hold and UP are waited for (in order behind the queued MOVEs). */
  private static void swipe(Sent s, float x1, float y1, float x2, float y2, long ms, long holdMs) throws Exception {
    long down = SystemClock.uptimeMillis();
    boolean ok = inject(s, touch(down, MotionEvent.ACTION_DOWN, x1, y1));
    long dur = Math.max(10, ms);
    int steps = (int) Math.max(2, Math.min(200, dur / 16));
    for (int i = 1; ok && i <= steps; i++) {
      long at = down + dur * i / steps;
      long wait = at - SystemClock.uptimeMillis();
      if (wait > 0) SystemClock.sleep(wait);
      ok = inject(s, touch(down, MotionEvent.ACTION_MOVE, x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps), false);
    }
    if (ok && holdMs > 0) { SystemClock.sleep(holdMs); inject(s, touch(down, MotionEvent.ACTION_MOVE, x2, y2)); }
    inject(s, touch(down, MotionEvent.ACTION_UP, x2, y2));
  }

  private static boolean inject(Sent s, InputEvent e) throws Exception { return inject(s, e, true); }

  /** Inject; `sync`: wait until it was handled (not for animations). An exception thrown before the event reached
   *  the input system (bad event, no permission) does not count as tried. The input manager first; when it refuses
   *  (SecurityException, a missing method: nothing was injected) UiAutomation from then on. */
  private static boolean inject(Sent s, InputEvent e, boolean sync) throws Exception {
    if (imInject != null) {
      try {
        boolean ok = (Boolean) imInject.invoke(im, e, sync ? MODE_WAIT_FOR_FINISH : MODE_ASYNC);
        s.tried++;
        if (ok) s.ok++;
        return ok;
      } catch (InvocationTargetException ite) {
        if (!(ite.getCause() instanceof SecurityException)) { s.tried++; return false; }   // it may have gone in
        imInject = null;   // not allowed here: nothing was injected; use UiAutomation for this and later events
      } catch (IllegalAccessException | IllegalArgumentException ex) {
        imInject = null;
      }
    }
    boolean ok;
    try {
      ok = inject3 != null ? (Boolean) inject3.invoke(ua, e, sync, false) : ua.injectInputEvent(e, sync);
    } catch (InvocationTargetException ite) {
      Throwable c = ite.getCause();
      if (c instanceof SecurityException || c instanceof IllegalArgumentException) { if (s.tried == 0) throw (Exception) c; ok = false; }
      else ok = false;
    } catch (SecurityException | IllegalArgumentException ex) {
      if (s.tried == 0) throw ex;
      ok = false;
    }
    s.tried++;
    if (ok) s.ok++;
    return ok;
  }

  /** Wait until no accessibility event has arrived for `quiet` ms (true), or `timeout` ms have passed (false). */
  private static boolean waitQuiet(long quiet, long timeout) {
    long start = SystemClock.uptimeMillis();
    synchronized (lastEvent) {
      while (true) {
        long now = SystemClock.uptimeMillis();
        long idleFor = now - lastEvent[0];
        if (idleFor >= quiet) return true;
        long left = timeout - (now - start);
        if (left <= 0) return false;
        try { lastEvent.wait(Math.max(1, Math.min(quiet - idleFor, left))); } catch (InterruptedException e) { return false; }
      }
    }
  }

  /** `<pd-hint bounds="[l,t][r,b]"/>` for each node showing its hint text (an empty field reports its hint as its
   *  text; the dump alone can't tell that from typed text). */
  private static void collectHints(AccessibilityNodeInfo n, StringBuilder sb, int depth) {
    if (n == null || depth > 150) return;
    if (android.os.Build.VERSION.SDK_INT >= 26 && n.isShowingHintText()) {
      Rect r = new Rect();
      n.getBoundsInScreen(r);
      sb.append("<pd-hint bounds=\"[").append(r.left).append(',').append(r.top).append("][")
        .append(r.right).append(',').append(r.bottom).append("]\"/>");
    }
    for (int i = 0; i < n.getChildCount(); i++) collectHints(n.getChild(i), sb, depth + 1);
  }

  /** Drop cached nodes so every dump reads the live hierarchy, like a fresh `uiautomator dump` process does. */
  private static void clearCache(UiAutomation u) {
    try { UiAutomation.class.getMethod("clearCache").invoke(u); return; } catch (Throwable t) { /* API < 34 */ }
    try {
      Class<?> c = Class.forName("android.view.accessibility.AccessibilityInteractionClient");
      Object client = c.getMethod("getInstance").invoke(null);
      c.getMethod("clearCache").invoke(client);
    } catch (Throwable t) { /* best effort */ }
  }

  private static void write(byte[] b) throws java.io.IOException {
    synchronized (OUT_LOCK) { out.write(b); out.flush(); }
  }

  private static byte[] readAll(File f) throws java.io.IOException {
    try (FileInputStream in = new FileInputStream(f)) {
      ByteArrayOutputStream bo = new ByteArrayOutputStream((int) Math.max(1024, f.length()));
      byte[] buf = new byte[65536];
      for (int n; (n = in.read(buf)) > 0; ) bo.write(buf, 0, n);
      return bo.toByteArray();
    }
  }
}
