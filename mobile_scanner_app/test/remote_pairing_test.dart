import 'package:flutter_test/flutter_test.dart';
import 'package:daksh_mobile_scanner/services/api_client.dart';
import 'package:daksh_mobile_scanner/services/settings_store.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  const local = 'http://192.168.1.20:3302';
  const remote = 'https://daksh.example.com';

  test('a single QR carries local WiFi and remote HTTPS endpoints', () {
    final pairing = <String, dynamic>{
      'type': 'daksh-pairing',
      'serverUrl': remote,
      'lanUrl': local,
      'remoteUrl': remote,
    };
    expect(SettingsStore.serverUrlFromPayload(pairing), local);
    expect(SettingsStore.normalizeRemoteServerUrl(pairing['remoteUrl']!),
        remote);
  });

  test('mobile hotspot can try only the QR-paired private address', () {
    expect(
      ApiClient.candidateBaseUrls(
          savedBaseUrl: local,
          remoteServerUrl: remote,
          preferRemote: true),
      [remote],
    );
    expect(
      ApiClient.candidateBaseUrls(
          savedBaseUrl: local,
          pairedLocalServerUrl: local,
          preferRemote: true),
      [local],
    );
    expect(
      ApiClient.candidateBaseUrls(
          savedBaseUrl: local, preferRemote: true),
      isEmpty,
    );
    expect(
      ApiClient.candidateBaseUrls(
          savedBaseUrl: local,
          remoteServerUrl: remote,
          pairedLocalServerUrl: local,
          preferRemote: false,
          localServerUrl: ''),
      [local, remote],
    );
  });

  test('legacy QR saves its private serverUrl as the paired hotspot endpoint',
      () async {
    SharedPreferences.setMockInitialValues({});
    final store = SettingsStore();
    await store.savePairingPayload(<String, dynamic>{
      'type': 'daksh-pairing',
      'serverUrl': local,
    });
    expect(await store.pairedLocalServerUrl, local);
  });

  test('a current pairing stores the pinned local HTTPS certificate', () async {
    SharedPreferences.setMockInitialValues({});
    final store = SettingsStore();
    const fingerprint =
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    await store.savePairingPayload(<String, dynamic>{
      'type': 'daksh-pairing',
      'serverUrl': 'https://192.168.1.20:3444',
      'lanUrl': 'https://192.168.1.20:3444',
      'localTlsCertificateSha256': fingerprint,
    });
    expect(await store.pairedLocalTlsCertificateSha256, fingerprint);
  });
}
