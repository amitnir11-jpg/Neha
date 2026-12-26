import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:mobile_scanner/mobile_scanner.dart';

import '../services/settings_store.dart';

class ServerQrScreen extends StatefulWidget {
  const ServerQrScreen({super.key});

  @override
  State<ServerQrScreen> createState() => _ServerQrScreenState();
}

class _ServerQrScreenState extends State<ServerQrScreen> {
  final MobileScannerController _controller = MobileScannerController(
    cameraResolution: const Size(1280, 720),
    detectionSpeed: DetectionSpeed.normal,
    detectionTimeoutMs: 500,
    facing: CameraFacing.back,
    // The portal may present the pairing data as either a QR code or a
    // conventional barcode containing the server URL. Do not restrict this
    // settings scanner to QR-only detection.
    formats: const <BarcodeFormat>[],
  );
  bool _handled = false;
  bool _torchEnabled = false;
  String _message = 'Point the camera at the Daksh pairing QR or server-address barcode.';

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  Future<void> _onDetect(BarcodeCapture capture) async {
    if (_handled) return;
    final raw = capture.barcodes
        .map((barcode) => barcode.rawValue ?? barcode.displayValue)
        .firstWhere((value) => value != null && value.trim().isNotEmpty,
            orElse: () => null);
    if (raw == null) return;
    Map<String, dynamic>? payload;
    try {
      final decoded = jsonDecode(raw);
      if (decoded is Map) payload = Map<String, dynamic>.from(decoded);
    } catch (_) {}
    if (payload != null && payload['type'] == 'daksh-pairing') {
      final pairing = payload;
      final url = SettingsStore.serverUrlFromPayload(pairing);
      if (url.isEmpty) {
        if (mounted) setState(() => _message = 'This pairing QR has no usable server URL. Refresh it on the Daksh PC and scan again.');
        return;
      }
      if (SettingsStore.isEnvironmentPinned &&
          SettingsStore.normalizeServerUrl(url) !=
              SettingsStore.normalizeServerUrl(SettingsStore.assignedServerUrl)) {
        if (mounted) {
          setState(() => _message =
              'This app is locked to the ${SettingsStore.environmentLabel} server. Scan a matching ${SettingsStore.environmentLabel} pairing code.');
        }
        return;
      }
      _handled = true;
      await _controller.stop();
      await SettingsStore().savePairingPayload(pairing);
      if (mounted) Navigator.of(context).pop(url);
      return;
    }
    final url = SettingsStore.normalizeServerUrl(raw);
    if (url.isEmpty) {
      if (mounted) setState(() => _message = 'This is not a Daksh pairing code. Scan the pairing QR or server-address barcode shown on the Daksh PC.');
      return;
    }
    if (SettingsStore.isEnvironmentPinned &&
        SettingsStore.normalizeServerUrl(url) !=
            SettingsStore.normalizeServerUrl(SettingsStore.assignedServerUrl)) {
      if (mounted) {
        setState(() => _message =
            'This app is locked to the ${SettingsStore.environmentLabel} server.');
      }
      return;
    }
    _handled = true;
    await _controller.stop();
    if (mounted) Navigator.of(context).pop(url);
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text('Scan Daksh Pairing Code'),
        actions: [
          IconButton(
            tooltip: _torchEnabled ? 'Turn torch off' : 'Turn torch on',
            icon: Icon(_torchEnabled ? Icons.flash_on : Icons.flash_off),
            onPressed: () async {
              await _controller.toggleTorch();
              if (mounted) setState(() => _torchEnabled = !_torchEnabled);
            },
          ),
        ],
      ),
      body: Column(
        children: [
          Expanded(
            child: MobileScanner(controller: _controller, onDetect: _onDetect),
          ),
          Padding(
            padding: const EdgeInsets.all(16),
            child: Text(
              _message,
              textAlign: TextAlign.center,
              style: const TextStyle(fontWeight: FontWeight.w700),
            ),
          ),
        ],
      ),
    );
  }
}
