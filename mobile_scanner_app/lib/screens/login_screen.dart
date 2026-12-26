import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../services/api_client.dart';
import '../services/server_discovery.dart';
import '../services/settings_store.dart';
import '../widgets/status_chip.dart';
import 'server_qr_screen.dart';

class LoginScreen extends StatefulWidget {
  const LoginScreen({super.key, required this.onLoggedIn});

  final VoidCallback onLoggedIn;

  @override
  State<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<LoginScreen> {
  final _formKey = GlobalKey<FormState>();
  final _settings = SettingsStore();
  final _serverController = TextEditingController();
  final _userController = TextEditingController();
  final _passwordController = TextEditingController();
  final _pinController = TextEditingController();
  bool _busy = true;
  String _message = '';

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final serverUrl = await _settings.serverUrl;
      if (!mounted) return;
      _serverController.text = serverUrl;
      setState(() {});
      await _autoDetectServer(silent: true);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  void dispose() {
    _serverController.dispose();
    _userController.dispose();
    _passwordController.dispose();
    _pinController.dispose();
    super.dispose();
  }

  Future<void> _scanServerQr() async {
    final url = await Navigator.of(context).push<String>(
        MaterialPageRoute(builder: (_) => const ServerQrScreen()));
    if (!mounted || url == null || url.isEmpty) return;
    final wasLocalhost = SettingsStore.isPhoneLocalhostUrl(url);
    await _settings.saveServerUrl(url);
    final savedUrl = await _settings.serverUrl;
    final remoteUrl = await _settings.remoteServerUrl;
    final remoteReady = remoteUrl.isNotEmpty;
    if (!mounted) return;
    _serverController.text = savedUrl;
    setState(() => _message = remoteReady
        ? 'Secure remote server saved from QR. You can now log in on mobile data or WiFi.'
        : wasLocalhost || SettingsStore.isLocalNetworkServerUrl(savedUrl)
            ? 'This QR is WiFi-only. Configure the Daksh PC secure remote URL, refresh its pairing QR, then scan again for mobile-data login.'
            : 'Server URL loaded from QR');
  }

  Future<void> _autoDetectServer({bool silent = false}) async {
    if (!silent) {
      setState(() {
        _busy = true;
        _message = 'Searching for Daksh PC server on this WiFi...';
      });
    }
    try {
      final server = await ServerDiscovery().discoverAndSave(_settings);
      if (!mounted) return;
      if (server == null) {
        if (!silent && mounted) {
          setState(
              () => _message = 'Daksh PC server not found on this network.');
        }
        return;
      }
      _serverController.text = server.serverUrl;
      if (mounted) {
        setState(() {
          _message = silent
              ? _message
              : 'Connected to ${server.serverUrl}${server.displayStatus.isNotEmpty ? ' - ${server.displayStatus}' : ''}';
        });
      }
    } finally {
      if (!silent && mounted) setState(() => _busy = false);
    }
  }

  Future<void> _testServer({bool silent = false}) async {
    if (!silent) {
      setState(() {
        _busy = true;
        _message = '';
      });
    }
    try {
      final wasLocalhost =
          SettingsStore.isPhoneLocalhostUrl(_serverController.text);
      await _settings.saveServerUrl(_serverController.text);
      _serverController.text = await _settings.serverUrl;
      final data = await ApiClient(_settings).health();
      final connectedUrl = await _settings.serverUrl;
      if (!mounted) return;
      _serverController.text = connectedUrl;
      if (!silent && mounted) {
        setState(() => _message = wasLocalhost
            ? 'The PC-only address was replaced. Server connected: ${data['db'] ?? data['postgresStatus'] ?? 'OK'}'
            : 'Server connected: ${data['db'] ?? data['postgresStatus'] ?? 'OK'}');
      }
    } catch (error) {
      if (!silent && mounted) setState(() => _message = error.toString());
    } finally {
      if (!silent && mounted) setState(() => _busy = false);
    }
  }

  Future<void> _login() async {
    if (!_formKey.currentState!.validate()) return;
    setState(() {
      _busy = true;
      _message = '';
    });
    try {
      final enteredWasLocalhost =
          SettingsStore.isPhoneLocalhostUrl(_serverController.text);
      if (enteredWasLocalhost) {
        await _autoDetectServer(silent: true);
      }
      await _settings.saveServerUrl(_serverController.text);
      _serverController.text = await _settings.serverUrl;
      final deviceId = await _settings.deviceId;
      final passwordText = _passwordController.text.trim();
      final pinText = _pinController.text.trim();
      final passwordLooksLikePin =
          pinText.isEmpty && RegExp(r'^\d{4}$').hasMatch(passwordText);
      final session = await ApiClient(_settings).login(
        username: _userController.text.trim(),
        password: passwordLooksLikePin ? '' : passwordText,
        pin: passwordLooksLikePin ? passwordText : pinText,
        // Dealer context is resolved by the connected Daksh server from the
        // authenticated user's assignment and its active audit.
        dealerCode: '',
        deviceId: deviceId,
      );
      await _settings.saveSession(session);
      await ApiClient(_settings).registerDevice(
        deviceId: deviceId,
        dealerCode: session.dealerCode,
        pendingCount: '0',
        failedCount: '0',
      );
      widget.onLoggedIn();
    } catch (error) {
      setState(() => _message = error.toString());
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<String?> _recoveryPrompt(String title, String label,
      {String initial = '',
      bool secret = false,
      TextInputType? keyboard}) async {
    final controller = TextEditingController(text: initial);
    try {
      return await showDialog<String>(
        context: context,
        builder: (dialogContext) => AlertDialog(
          title: Text(title),
          content: TextField(
            controller: controller,
            autofocus: true,
            obscureText: secret,
            keyboardType: keyboard,
            textInputAction: TextInputAction.done,
            decoration: InputDecoration(labelText: label),
            onSubmitted: (value) =>
                Navigator.of(dialogContext).pop(value.trim()),
          ),
          actions: [
            TextButton(
                onPressed: () => Navigator.of(dialogContext).pop(),
                child: const Text('Cancel')),
            FilledButton(
                onPressed: () =>
                    Navigator.of(dialogContext).pop(controller.text.trim()),
                child: const Text('Continue')),
          ],
        ),
      );
    } finally {
      controller.dispose();
    }
  }

  Future<void> _forgotPassword() => _recover('password');
  Future<void> _forgotUsername() => _recover('username');

  Future<void> _recover(String purpose) async {
    if (_busy) return;
    final email = await _recoveryPrompt(
      purpose == 'username' ? 'Forgot username' : 'Forgot password',
      'Registered email address',
      keyboard: TextInputType.emailAddress,
    );
    if (!mounted || email == null || email.trim().isEmpty) return;
    final username = purpose == 'password'
        ? (_userController.text.trim().isEmpty
            ? ''
            : _userController.text.trim())
        : '';
    setState(() {
      _busy = true;
      _message = '';
    });
    try {
      await _settings.saveServerUrl(_serverController.text);
      _serverController.text = await _settings.serverUrl;
      final api = ApiClient(_settings);
      final started = await api.startRecovery(
          purpose: purpose, email: email, username: username);
      final challengeId = (started['challengeId'] ?? '').toString();
      if (challengeId.isEmpty) {
        throw ApiException(
            'Recovery could not be started. Check the registered email and try again.');
      }
      if (mounted) {
        setState(() => _message =
            'If the account can be recovered, a verification code has been sent to its registered email.');
      }
      final code = await _recoveryPrompt('Verify your email', '6-digit code',
          keyboard: TextInputType.number);
      if (!mounted || !context.mounted || code == null || code.isEmpty) return;
      final verification =
          await api.verifyRecoveryEmail(challengeId: challengeId, code: code);
      final questions = (verification['questions'] as List<dynamic>? ?? [])
          .cast<Map<String, dynamic>>();
      if (questions.isEmpty) {
        throw ApiException(
            'No recovery question is configured for this account. Contact your Daksh administrator.');
      }
      if (!mounted) return;
      final selectedQuestion = await showDialog<Map<String, dynamic>>(
        context: context,
        builder: (dialogContext) => SimpleDialog(
          title: const Text('Security question'),
          children: questions
              .map((question) => SimpleDialogOption(
                    onPressed: () => Navigator.of(dialogContext).pop(question),
                    child: Text((question['question'] ?? '').toString()),
                  ))
              .toList(),
        ),
      );
      if (!mounted || !context.mounted || selectedQuestion == null) return;
      final answer = await _recoveryPrompt(
          'Security question verification', 'Your answer');
      if (!mounted || answer == null || answer.isEmpty) return;
      final checked = await api.verifyRecoveryAnswer(
        challengeId: challengeId,
        questionKey: (selectedQuestion['key'] ?? '').toString(),
        answer: answer,
      );
      final accounts = (checked['accounts'] as List<dynamic>? ?? [])
          .cast<Map<String, dynamic>>();
      if (accounts.isEmpty) {
        throw ApiException(
            'No account matched the verification details. Contact your administrator.');
      }
      if (!mounted) return;
      Map<String, dynamic>? selected = accounts.first;
      if (accounts.length > 1 || purpose == 'username') {
        selected = await showDialog<Map<String, dynamic>>(
          context: context,
          builder: (dialogContext) {
            var chosen = accounts.first;
            return StatefulBuilder(
                builder: (context, setDialogState) => AlertDialog(
                      title: const Text('Select your username'),
                      content: Column(
                          mainAxisSize: MainAxisSize.min,
                          children: accounts
                              .map((account) =>
                                  RadioListTile<Map<String, dynamic>>(
                                    value: account,
                                    groupValue: chosen,
                                    title: Text(
                                        (account['username'] ?? '').toString()),
                                    subtitle: Text(
                                        'Role: ${(account['role'] ?? '').toString()}'),
                                    onChanged: (value) => setDialogState(
                                        () => chosen = value ?? chosen),
                                  ))
                              .toList()),
                      actions: [
                        TextButton.icon(
                            onPressed: () => Clipboard.setData(ClipboardData(
                                text: (chosen['username'] ?? '').toString())),
                            icon: const Icon(Icons.copy),
                            label: const Text('Copy Username')),
                        FilledButton(
                            onPressed: () =>
                                Navigator.of(dialogContext).pop(chosen),
                            child: const Text('Continue')),
                      ],
                    ));
          },
        );
        if (!mounted || selected == null) return;
      }
      final selectedAccount = selected;
      if (purpose == 'username') {
        if (mounted) {
          setState(() => _message =
              'Username: ${selectedAccount['username'] ?? ''} · Role: ${selectedAccount['role'] ?? ''}');
        }
        return;
      }
      final password =
          await _recoveryPrompt('Reset password', 'New password', secret: true);
      if (!mounted || password == null) return;
      final confirm = await _recoveryPrompt(
          'Confirm password', 'Re-enter new password',
          secret: true);
      if (!mounted || confirm == null) return;
      final completed = await api.completeRecovery(
        grant: (checked['grant'] ?? '').toString(),
        userId: (selectedAccount['userId'] ?? '').toString(),
        newPassword: password,
        confirmPassword: confirm,
      );
      if (mounted) {
        setState(() => _message =
            (completed['message'] ?? 'Password reset. Please log in again.')
                .toString());
      }
    } catch (error) {
      final message = error is ApiException && error.retryable
          ? 'Recovery requires an internet connection to reach the Daksh server. Offline scanning remains available.'
          : error.toString();
      if (mounted) setState(() => _message = message);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Daksh Scan')),
      body: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(18),
          child: Form(
            key: _formKey,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                Container(
                  padding: const EdgeInsets.all(18),
                  decoration: BoxDecoration(
                    gradient: const LinearGradient(
                      begin: Alignment.topLeft,
                      end: Alignment.bottomRight,
                      colors: [Color(0xFF0E1B2A), Color(0xFF0F4C81)],
                    ),
                    borderRadius: BorderRadius.circular(24),
                  ),
                  child: const Row(
                    children: [
                      _LoginMark(),
                      SizedBox(width: 14),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Text(
                              'Secure login',
                              style: TextStyle(
                                color: Colors.white,
                                fontSize: 24,
                                fontWeight: FontWeight.w900,
                              ),
                            ),
                            SizedBox(height: 6),
                            Text(
                              'Connect to the Daksh web portal. Login and dealer verification unlock the scanner.',
                              style: TextStyle(
                                color: Color(0xDDF4F7FB),
                                height: 1.45,
                              ),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ),
                ),
                const SizedBox(height: 18),
                if (SettingsStore.isEnvironmentPinned) ...[
                  StatusChip(
                    label: '${SettingsStore.environmentLabel} server',
                    color: SettingsStore.isTestingEnvironment
                        ? Colors.deepOrange
                        : Colors.blue,
                    icon: Icons.lock_outline,
                  ),
                  const SizedBox(height: 8),
                  SelectableText(
                    SettingsStore.assignedServerUrl,
                    style: const TextStyle(color: Color(0xDDF4F7FB)),
                  ),
                ] else ...[
                  TextFormField(
                    controller: _serverController,
                    enabled: !_busy,
                    keyboardType: TextInputType.url,
                    decoration: const InputDecoration(
                        labelText: 'Daksh Server',
                        prefixIcon: Icon(Icons.cloud),
                        helperText:
                            'WiFi: local server discovery. Mobile data: secure remote URL or QR pairing.'),
                    validator: (_) => null,
                  ),
                  const SizedBox(height: 10),
                  Row(
                    children: [
                      Expanded(
                          child: OutlinedButton.icon(
                              onPressed: _busy ? null : _scanServerQr,
                              icon: const Icon(Icons.qr_code_scanner),
                              label: const Text('Scan Server QR'))),
                      const SizedBox(width: 10),
                      Expanded(
                          child: OutlinedButton.icon(
                              onPressed: _busy ? null : _autoDetectServer,
                              icon: const Icon(Icons.wifi_tethering),
                              label: const Text('Auto Detect'))),
                    ],
                  ),
                  const SizedBox(height: 10),
                  OutlinedButton.icon(
                      onPressed: _busy ? null : _testServer,
                      icon: const Icon(Icons.network_check),
                      label: const Text('Test Server')),
                ],
                const SizedBox(height: 14),
                TextFormField(
                  controller: _userController,
                  decoration: const InputDecoration(
                      labelText: 'User ID', prefixIcon: Icon(Icons.person)),
                  validator: (value) => (value ?? '').trim().isEmpty
                      ? 'User ID is required'
                      : null,
                ),
                const SizedBox(height: 14),
                TextFormField(
                  controller: _passwordController,
                  obscureText: true,
                  decoration: const InputDecoration(
                      labelText: 'Password', prefixIcon: Icon(Icons.lock)),
                ),
                const SizedBox(height: 14),
                TextFormField(
                  controller: _pinController,
                  obscureText: true,
                  keyboardType: TextInputType.number,
                  maxLength: 4,
                  decoration: const InputDecoration(
                      labelText: '4-digit PIN', prefixIcon: Icon(Icons.pin)),
                ),
                const SizedBox(height: 18),
                FilledButton.icon(
                  onPressed: _busy ? null : _login,
                  icon: _busy
                      ? const SizedBox(
                          width: 18,
                          height: 18,
                          child: CircularProgressIndicator(strokeWidth: 2))
                      : const Icon(Icons.login),
                  label: const Text('Login and Start Scanning'),
                ),
                Wrap(alignment: WrapAlignment.end, children: [
                  TextButton(
                      onPressed: _busy ? null : _forgotUsername,
                      child: const Text('Forgot Username?')),
                  TextButton(
                      onPressed: _busy ? null : _forgotPassword,
                      child: const Text('Forgot Password?')),
                ]),
                if (_message.isNotEmpty) ...[
                  const SizedBox(height: 14),
                  Text(_message,
                      style: TextStyle(
                          color: _message.toLowerCase().contains('connected')
                              ? Colors.green
                              : Colors.red,
                          fontWeight: FontWeight.w800)),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class _LoginMark extends StatelessWidget {
  const _LoginMark();

  @override
  Widget build(BuildContext context) {
    return Container(
      width: 68,
      height: 68,
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: Colors.white.withOpacity(0.14),
        border: Border.all(color: Colors.white.withOpacity(0.16)),
      ),
      child: const Icon(Icons.qr_code_scanner, color: Colors.white, size: 32),
    );
  }
}
