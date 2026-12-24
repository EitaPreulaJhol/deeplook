import Java from 'frida-java-bridge';

// Ganchos do Frida no aplicativo analisado: o que ele pede ao Android. Uma linha de JSON por chamada, no
// formato do monitor de API do Windows (apimon/), que a API ja le.
/* global Process, console, int64 */

const CAP = 300;
const PREVIEW = 512;
const counts = {};

function log(api, args, result) {
  counts[api] = (counts[api] || 0) + 1;
  if (counts[api] > CAP) return;
  const line = { t: Date.now(), i: Process.getCurrentThreadId(), a: api, g: args };
  if (typeof result === 'number') line.r = result;
  console.log(JSON.stringify(line));
}

/** O pacote, da linha de comando do processo. */
function processName() {
  const reader = Java.use('java.io.BufferedReader').$new(
    Java.use('java.io.FileReader').$new('/proc/self/cmdline'),
  );
  return String(reader.readLine()).split('\0')[0].trim();
}

const text = (v) => (v === null || v === undefined ? null : String(v).slice(0, 1000));

/** Um byte[] do Java: o tamanho e o comeco, em hexadecimal. */
function bytes(b, from, size) {
  if (b === null || b === undefined) return null;
  const at = from || 0;
  const n = size === undefined ? b.length - at : size;
  let hex = '';
  for (let i = at; i < at + Math.min(n, PREVIEW); i++)
    hex += ('0' + (b[i] & 0xff).toString(16)).slice(-2);
  return { n, x: hex };
}

/** Todas as assinaturas de um metodo; uma classe que esta versao nao tem e ignorada. */
function each(type, method, before, after) {
  let cls;
  try {
    cls = Java.use(type);
  } catch {
    return;
  }
  if (!cls[method]) return;
  cls[method].overloads.forEach((o) => {
    o.implementation = function (...args) {
      if (before) {
        try {
          before.call(this, args, o);
        } catch {
          /* o aplicativo segue */
        }
      }
      const ret = o.apply(this, args);
      if (after) {
        try {
          after.call(this, args, ret);
        } catch {
          /* idem */
        }
      }
      return ret;
    };
  });
}

/** So registra: nome e os argumentos simples. */
const note = (type, method, name) =>
  each(type, method, (args) =>
    log(
      name,
      args
        .filter((a) => a === null || typeof a !== 'object')
        .map((a) => (typeof a === 'number' ? a : text(a))),
    ),
  );

const SENSITIVE =
  /^content:\/\/(?:sms|mms|com\.android\.contacts|contacts|call_log|com\.android\.calendar|telephony|browser|media)/;
const PROBES =
  /(?:^|\/)(?:su|busybox|magisk|frida[\w-]*|qemu[\w-]*|goldfish|genyd|vbox\w*|houdini\w*|Superuser\.apk)$|frida|xposed/i;
const PROPS = /qemu|hardware|product|fingerprint|secure|debuggable|serial|bootloader/;
const INTENTS =
  /INSTALL|DELETE|UNINSTALL|VIEW|DIAL|CALL|SENDTO|ACCESSIBILITY|ADD_DEVICE_ADMIN|MANAGE_OVERLAY|MANAGE_UNKNOWN|IGNORE_BATTERY|NOTIFICATION_LISTENER|DEFAULT_SMS|CHANGE_DEFAULT/;
// Janela por cima dos outros aplicativos: TYPE_PHONE, SYSTEM_ALERT, SYSTEM_OVERLAY e APPLICATION_OVERLAY.
const OVERLAYS = [2002, 2003, 2006, 2010, 2038];

// O aplicativo nasce parado, esperando um depurador (am start -D), e o ActivityThread ainda nao tem um
// aplicativo: por isso o performNow. No fim, os ganchos fazem de conta que o depurador chegou.
Java.performNow(() => {
  console.log(JSON.stringify({ image: processName() }));

  // Sem isto, um metodo pequeno embutido em outro escaparia do gancho.
  Java.deoptimizeBootImage();

  // ---- dados do aparelho
  each('android.telephony.SmsManager', 'sendTextMessage', (a) =>
    log('SmsManager.sendTextMessage', [text(a[0]), text(a[2])]),
  );
  each('android.telephony.SmsManager', 'sendMultipartTextMessage', (a) =>
    log('SmsManager.sendMultipartTextMessage', [text(a[0]), text(a[2])]),
  );
  each('android.content.ContentResolver', 'query', (a) => {
    const uri = text(a[0]);
    if (SENSITIVE.test(uri)) log('ContentResolver.query', [uri]);
  });
  for (const m of [
    'getDeviceId',
    'getImei',
    'getSubscriberId',
    'getLine1Number',
    'getSimSerialNumber',
  ]) {
    note('android.telephony.TelephonyManager', m, 'TelephonyManager.' + m);
  }
  for (const m of ['requestLocationUpdates', 'getLastKnownLocation']) {
    note('android.location.LocationManager', m, 'LocationManager.' + m);
  }
  note('android.hardware.Camera', 'open', 'Camera.open');
  note('android.hardware.camera2.CameraManager', 'openCamera', 'CameraManager.openCamera');
  note('android.media.MediaRecorder', 'start', 'MediaRecorder.start');
  note('android.media.AudioRecord', 'startRecording', 'AudioRecord.startRecording');
  note(
    'android.service.notification.NotificationListenerService',
    'getActiveNotifications',
    'NotificationListener.getActiveNotifications',
  );
  each('android.provider.Settings$Secure', 'getString', (a) => {
    if (/android_id|accessibility|notification_listeners|sms_default/.test(text(a[1])))
      log('SecureSettings.getString', [text(a[1])]);
  });

  // ---- teclado, tela e outros aplicativos
  each('android.view.WindowManagerGlobal', 'addView', (a) => {
    const params = Java.cast(a[1], Java.use('android.view.WindowManager$LayoutParams'));
    if (OVERLAYS.includes(params.type.value)) log('WindowManager.addView', [params.type.value]);
  });
  note(
    'android.accessibilityservice.AccessibilityService',
    'performGlobalAction',
    'AccessibilityService.performGlobalAction',
  );
  note(
    'android.accessibilityservice.AccessibilityService',
    'getRootInActiveWindow',
    'AccessibilityService.getRootInActiveWindow',
  );
  note(
    'android.view.accessibility.AccessibilityNodeInfo',
    'performAction',
    'AccessibilityNodeInfo.performAction',
  );
  note('android.content.ClipboardManager', 'getPrimaryClip', 'ClipboardManager.getPrimaryClip');
  note('android.content.ClipboardManager', 'setPrimaryClip', 'ClipboardManager.setPrimaryClip');

  // ---- administrador do aparelho e icone escondido
  for (const m of ['lockNow', 'resetPassword', 'wipeData', 'setCameraDisabled']) {
    note('android.app.admin.DevicePolicyManager', m, 'DevicePolicyManager.' + m);
  }
  each('android.app.ApplicationPackageManager', 'setComponentEnabledSetting', (a) =>
    log('PackageManager.setComponentEnabledSetting', [text(a[0]), a[1]]),
  );

  // ---- codigo carregado, comandos e instalacao
  each('dalvik.system.DexClassLoader', '$init', (a) => log('DexClassLoader.init', [text(a[0])]));
  each('dalvik.system.InMemoryDexClassLoader', '$init', () =>
    log('InMemoryDexClassLoader.init', []),
  );
  each('java.lang.Runtime', 'load', (a) => log('Runtime.load', [text(a[0])]));
  each('java.lang.ProcessBuilder', 'start', function () {
    log('ProcessBuilder.start', [text(this.command().toString())]);
  });
  note('android.content.pm.PackageInstaller$Session', 'commit', 'PackageInstaller.commit');
  each('android.app.Instrumentation', 'execStartActivity', (a) => {
    for (const x of a) {
      if (x === null || typeof x !== 'object' || x.$className !== 'android.content.Intent')
        continue;
      const action = text(x.getAction());
      if (action && INTENTS.test(action))
        log('Activity.startActivity', [action, text(x.getDataString())]);
    }
  });

  // ---- criptografia: o texto antes de cifrar e depois de decifrar, e a chave
  each('javax.crypto.Cipher', 'init', function (a) {
    if (a[1] !== null && a[1].getEncoded)
      log('Cipher.init', [
        text(this.getAlgorithm()),
        a[0] === 1 ? 'encrypt' : 'decrypt',
        bytes(a[1].getEncoded()),
      ]);
  });
  each('javax.crypto.Cipher', 'doFinal', null, function (a, ret) {
    const encrypting = this.opmode.value === 1;
    const plain = encrypting ? a[0] : ret;
    if (!plain || plain.length === undefined) return;
    log('Cipher.doFinal', [
      encrypting ? 'encrypt' : 'decrypt',
      encrypting && typeof a[1] === 'number' ? bytes(plain, a[1], a[2]) : bytes(plain),
    ]);
  });

  // ---- rede e paginas
  each('java.net.URL', 'openConnection', function () {
    log('URL.openConnection', [text(this.toString())]);
  });
  each('android.webkit.WebView', 'loadUrl', (a) => log('WebView.loadUrl', [text(a[0])]));
  each('android.webkit.WebView', 'addJavascriptInterface', (a) =>
    log('WebView.addJavascriptInterface', [text(a[1])]),
  );

  // ---- o aparelho e de verdade?
  for (const m of ['getInstalledPackages', 'getInstalledApplications']) {
    note('android.app.ApplicationPackageManager', m, 'PackageManager.' + m);
  }
  each('java.io.File', 'exists', function () {
    const path = text(this.getAbsolutePath());
    if (PROBES.test(path)) log('File.exists', [path]);
  });
  each('android.os.SystemProperties', 'get', (a) => {
    if (PROPS.test(text(a[0]))) log('SystemProperties.get', [text(a[0])]);
  });

  // No metodo nativo: a chamada de quem espera ja esta embutida no codigo compilado do Android.
  const vm = Java.use('dalvik.system.VMDebug');
  let waiting = true;
  vm.lastDebuggerActivity.implementation = () => {
    waiting = false;
    return int64(-1);
  };
  vm.isDebuggerConnected.implementation = () => {
    if (waiting) return true;
    log('Debug.isDebuggerConnected', []);
    return false;
  };
});
