import 'package:flutter_test/flutter_test.dart';

import 'package:daksh_mobile_scanner/services/api_client.dart';
import 'package:daksh_mobile_scanner/services/settings_store.dart';

void main() {
  test('the build is pinned to its environment and matching Railway host', () {
    expect(SettingsStore.isEnvironmentPinned, isTrue);

    final testing = SettingsStore.environmentName == 'testing';
    expect(SettingsStore.environmentName, testing ? 'testing' : 'production');
    expect(SettingsStore.environmentLabel, testing ? 'Testing' : 'Production');
    expect(SettingsStore.environmentAppName,
        testing ? 'Daksh Testing' : 'Daksh Inventory');
    expect(Uri.parse(SettingsStore.assignedServerUrl).host,
        testing ? 'neha-testing-testing.up.railway.app' : 'dakshinventory.up.railway.app');

    final candidates = ApiClient.candidateBaseUrls(
      savedBaseUrl: SettingsStore.assignedServerUrl,
      remoteServerUrl: SettingsStore.assignedServerUrl,
      pairedLocalServerUrl: '',
      preferRemote: false,
    );
    expect(candidates, [SettingsStore.assignedServerUrl]);
  }, skip: !SettingsStore.isEnvironmentPinned);
}
