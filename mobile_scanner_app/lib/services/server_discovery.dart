import 'dart:async';
import 'dart:io';

import 'package:http/http.dart' as http;
import 'package:multicast_dns/multicast_dns.dart';
import 'package:connectivity_plus/connectivity_plus.dart';

import 'settings_store.dart';

class DiscoveredServer {
  const DiscoveredServer({
    required this.serverUrl,
    this.displayStatus = '',
    this.serverId = '',
    this.hostname = '',
  });

  final String serverUrl;
  final String displayStatus;
  final String serverId;
  final String hostname;
}

/// Finds the configured cloud server or Daksh's local mDNS service.
class ServerDiscovery {
  Future<DiscoveredServer?> discoverAndSave(
    SettingsStore settings, {
    Duration timeout = const Duration(seconds: 4),
  }) async {
    if (SettingsStore.isEnvironmentPinned) {
      final url = SettingsStore.normalizeServerUrl(SettingsStore.assignedServerUrl);
      if (url.isEmpty || !await _isDakshServer(url, timeout)) return null;
      return DiscoveredServer(
        serverUrl: url,
        displayStatus: '${SettingsStore.environmentLabel} server online',
      );
    }
    final saved = await settings.savedServerUrl;
    final remote = await settings.remoteServerUrl;
    final pairedLocal = await settings.pairedLocalServerUrl;
    final cellular = await Connectivity().checkConnectivity() ==
        ConnectivityResult.mobile;
    final candidates = <String>{
      if (!cellular && pairedLocal.isNotEmpty) pairedLocal,
      if (!cellular && saved.isNotEmpty) saved,
      if (remote.isNotEmpty) remote,
      if (cellular &&
          remote.isEmpty &&
          SettingsStore.normalizeRemoteServerUrl(saved).isNotEmpty)
        saved,
      if (SettingsStore.productionServerUrl.isNotEmpty)
        SettingsStore.productionServerUrl,
    };

    for (final candidate in candidates) {
      final url = SettingsStore.normalizeServerUrl(candidate);
      if (url.isNotEmpty && await _isDakshServer(url, timeout)) {
        if (!cellular) await settings.saveDiscoveredServer(url: url);
        return DiscoveredServer(
          serverUrl: url,
          displayStatus: 'Server online',
        );
      }
    }

    // Android reports the device as using mobile data when it is the owner of
    // a hotspot.  A Daksh PC joined to that hotspot is still a local peer, so
    // try short mDNS discovery before declaring the paired server unreachable.
    // On ordinary cellular data this fails quickly and remote HTTPS remains
    // the only usable endpoint.
    final local = await _discoverLocal(
      cellular ? const Duration(seconds: 2) : timeout,
    );
    if (local == null) return null;
    await settings.saveDiscoveredServer(
      url: local.serverUrl,
      identity: local.serverId,
      hostname: local.hostname,
    );
    return local;
  }

  Future<DiscoveredServer?> _discoverLocal(Duration timeout) async {
    final client = MDnsClient();
    try {
      await client.start().timeout(timeout);
      try {
        final instance = await client
            .lookup<PtrResourceRecord>(
              ResourceRecordQuery.serverPointer('_daksh._tcp.local'),
            )
            .first
            .timeout(timeout);
        final service = await client
            .lookup<SrvResourceRecord>(
              ResourceRecordQuery.service(instance.domainName),
            )
            .first
            .timeout(timeout);
        final address = await client
            .lookup<IPAddressResourceRecord>(
              ResourceRecordQuery.addressIPv4(service.target),
            )
            .first
            .timeout(timeout);
        final url = 'http://${address.address.address}:${service.port}';
        if (await _isDakshServer(url, timeout)) {
          return DiscoveredServer(
            serverUrl: url,
            displayStatus: 'Daksh server discovered on WiFi',
            hostname: service.target,
          );
        }
      } catch (_) {}

      // Older local installs may advertise only the daksh.local A record.
      final addresses = await client
          .lookup<IPAddressResourceRecord>(
            ResourceRecordQuery.addressIPv4(SettingsStore.localHostname),
          )
          .first
          .timeout(timeout);
      final url =
          'http://${addresses.address.address}:${SettingsStore.localServerPort}';
      if (await _isDakshServer(url, timeout)) {
        return DiscoveredServer(
          serverUrl: url,
          displayStatus: 'Daksh server discovered on WiFi',
          hostname: SettingsStore.localHostname,
        );
      }
    } on TimeoutException {
      return null;
    } on SocketException {
      return null;
    } catch (_) {
      return null;
    } finally {
      try {
        client.stop();
      } catch (_) {}
    }
    return null;
  }

  Future<bool> _isDakshServer(String baseUrl, Duration timeout) async {
    try {
      final uri = Uri.parse('${baseUrl.replaceAll(RegExp(r'/+$'), '')}/health');
      final response = await http.get(uri).timeout(timeout);
      return response.statusCode >= 200 && response.statusCode < 300;
    } catch (_) {
      return false;
    }
  }
}
