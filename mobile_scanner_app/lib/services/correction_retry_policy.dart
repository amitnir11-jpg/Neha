import 'dart:math' as math;

class CorrectionRetryPolicy {
  static const maxAttempts = 6;
  static const _baseDelay = Duration(seconds: 15);
  static const _maxDelay = Duration(minutes: 15);

  static bool canRetry({required bool retryable, required int attempt}) =>
      retryable && attempt < maxAttempts;

  static Duration delayForAttempt(int attempt) {
    if (attempt < 1) return Duration.zero;
    final multiplier = 1 << math.min(attempt - 1, 10);
    final milliseconds = math.min(
      _baseDelay.inMilliseconds * multiplier,
      _maxDelay.inMilliseconds,
    );
    return Duration(milliseconds: milliseconds);
  }

  static bool isDue(Object? value, {DateTime? now}) {
    if (value == null || value.toString().trim().isEmpty) return true;
    final nextAttempt = DateTime.tryParse(value.toString());
    if (nextAttempt == null) return true;
    return !nextAttempt.isAfter(now ?? DateTime.now());
  }
}
