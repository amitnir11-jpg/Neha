function isDatabaseConnectionError(error) {
  const code = error && (error.code || error.errorCode);
  return ['P1001', 'P1002', 'P1008', 'P1017', 'P2024', '57P01', 'E57P01'].includes(code)
    || /can't reach database server|server has closed the connection|server closed the connection unexpectedly|connection pool timed out|timed out fetching a new connection|connection terminated unexpectedly|connection reset by peer|terminating connection due to administrator command|socket hang up|econnreset|etimedout|ehostunreach|enotfound/i.test(String(error && error.message || ''));
}

const DATABASE_UNAVAILABLE_MESSAGE = 'Database temporarily unavailable. Please try again shortly.';

module.exports = { isDatabaseConnectionError, DATABASE_UNAVAILABLE_MESSAGE };
