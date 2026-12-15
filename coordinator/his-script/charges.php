<?php
/**
 * The payment service's window on the HIS: one patient's unpaid charges of the last days, read only (ADR 0028).
 *
 * It sits beside appointments.php and telemed-appointments.php, on the host that serves the hospital's other HIS
 * scripts, in the directory that holds that host's config.php and mysql.php, and connects the way those scripts do:
 * mysql.php's connectSQL() with an entry of config.php's $CONFIGS['server'], the read-only replica by default. So it
 * holds no database password of its own (ADR 0023). It answers the payment service alone:
 *
 *     POST charges.php                      Content-Type: application/json
 *     Authorization: Bearer <JWT>           {"hn": "<HN>", "days": 7}
 *     X-Coordinator-Token: <the same JWT>
 *
 *     {"statusCode": 200, "data": {"charges": [
 *         {"sendDate": "2026-12-14", "clinic": "GYN", "doctor": 205, "docNo": "<DOCNO>", "serviceCode": "<code>",
 *          "money": 350}]}}
 *
 * It gives the HN's rows of OPD.Allmoney with PAY = 'N' and a SENDDATE from `days` back up to today, both in
 * $TIME_ZONE, and of each row the SENDDATE, C_OPD, C_DOCT, DOCNO, SER_CODE and MONEY, and nothing else. A SENDDATE
 * after today is never given: the table holds 2999-01-01 on some rows. `days` is 7 when the request leaves it out, and
 * is cut to $MAX_DAYS when it is more, so a caller cannot read further back. `money` is in baht.
 *
 * The JWT is HS256, signed with $JWT_SECRET, which the payment service holds as the secret of its HIS script. It must
 * carry `iss` equal to $JWT_ISSUER and an `exp` that has not passed and is no further ahead than $JWT_MAX_LIFETIME
 * seconds; the service signs a new one for every request, valid for 60 seconds. Both hosts' clocks must agree to within
 * $JWT_LEEWAY seconds (NTP). The token comes in Authorization and again in X-Coordinator-Token, because some PHP setups
 * (CGI, FastCGI) do not pass Authorization to the script.
 *
 * Refusals, as the host's scripts answer them, with the same HTTP status: 405 not a POST, 403 an address not in
 * $ALLOWED_IPS, 401 no token or a refused one, 400 no HN or not one, or `days` that is not a whole number of at least
 * 1, 503 the HIS could not be read, 500 $JWT_SECRET not filled. mysql.php answers a failed connection itself, with
 * {"statusCode": 500, "error": "connect_error"}.
 *
 * Fill the settings on the host only. Never commit the filled file: it holds the secret.
 * Written for PHP 5.3 and later, with mysqli, as mysql.php is.
 */

// ---- Settings: fill these on the host. ----------------------------------------------------------------------------

// The key of the JWTs: the payment service's secret for this script, the same on both sides, 32 characters at least
// (`openssl rand -hex 32`).
$JWT_SECRET = '';

// The `iss` the JWTs must carry.
$JWT_ISSUER = 'payment-service';

// How far the two hosts' clocks may differ, and how far ahead a JWT's `exp` may be, in seconds.
$JWT_LEEWAY = 60;
$JWT_MAX_LIFETIME = 300;

// The payment service's host addresses as this host sees them, such as array('172.29.70.166'). Empty, any address may
// ask, and only the JWT keeps others out. The answer holds a patient's charges: fill it.
$ALLOWED_IPS = array();

// The entry of config.php's $CONFIGS['server'] to connect with. Its user needs SELECT on OPD.Allmoney, and should have
// nothing that writes.
$HIS_CONNECTION = 'HIS_REPLICATION_READONLY';

// The directory that holds the host's config.php and mysql.php.
$LIB_DIR = dirname(__FILE__);

// "Today" is taken in this time zone. Keep it the payment service's.
$TIME_ZONE = 'Asia/Bangkok';

// ---- End of the settings. -----------------------------------------------------------------------------------------

// How many days back a request reads when it says nothing, and the most it may read.
$DEFAULT_DAYS = 7;
$MAX_DAYS = 31;

/**
 * The statement that reads the charges. It names its columns, so nothing else of the table is read; the upper bound of
 * SENDDATE is today, so the far-future dates the table holds are never read. The service groups and sorts again; this
 * order only keeps the answer steady.
 */
$CHARGES_SQL = 'SELECT SENDDATE AS senddate, C_OPD AS c_opd, C_DOCT AS c_doct, DOCNO AS docno, SER_CODE AS ser_code, '
    . 'MONEY AS money FROM OPD.Allmoney WHERE HN = ? AND PAY = \'N\' AND SENDDATE >= ? AND SENDDATE <= ? '
    . 'ORDER BY SENDDATE, C_OPD, DOCNO, SER_CODE LIMIT 5000';

// A PHP warning on the page would be sent to the caller, and could hold the HIS's address.
ini_set('display_errors', '0');
@set_time_limit(20);
date_default_timezone_set($TIME_ZONE);

/**
 * Sends the answer as the host's scripts do, {"statusCode": ..., "data" or "message": ...}, with the same HTTP status,
 * and stops.
 *
 * @param int $status The status.
 * @param string $key "data" or "message".
 * @param mixed $value What goes under it.
 */
function charges_answer($status, $key, $value)
{
    if (function_exists('http_response_code')) {
        http_response_code($status);
    } else {
        header('X-Telemed-Status: ' . $status, true, $status);
    }

    $json = json_encode(array('statusCode' => $status, $key => $value));

    // json_encode gives false for text that is not UTF-8, such as a name the connection could not convert.
    if ($json === false) {
        error_log('unpaid charges: could not encode the answer as JSON');
        charges_answer(503, 'message', 'his_unavailable');
    }
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo $json;
    exit;
}

/**
 * Compares two strings in a time that does not tell how much of them matched.
 *
 * @param string $expected What it must be.
 * @param string $given What the request sent.
 * @return bool
 */
function charges_same_secret($expected, $given)
{
    if (function_exists('hash_equals')) {
        return hash_equals($expected, $given);
    }
    if (strlen($expected) !== strlen($given)) {
        return false;
    }
    $diff = 0;
    for ($i = 0; $i < strlen($expected); $i++) {
        $diff |= ord($expected[$i]) ^ ord($given[$i]);
    }

    return $diff === 0;
}

/**
 * Decodes base64url, as a JWT's parts are written.
 *
 * @param string $part The part.
 * @return string|false
 */
function charges_base64url_decode($part)
{
    if (!preg_match('~^[A-Za-z0-9_-]*$~', $part)) {
        return false;
    }
    $padded = strtr($part, '-_', '+/');
    if (strlen($padded) % 4 !== 0) {
        $padded .= str_repeat('=', 4 - strlen($padded) % 4);
    }

    return base64_decode($padded, true);
}

/**
 * The JWT the request carries: `Authorization: Bearer <JWT>`, else `X-Coordinator-Token`.
 *
 * @return string Empty when there is none.
 */
function charges_request_token()
{
    $authorization = '';
    foreach (array('HTTP_AUTHORIZATION', 'REDIRECT_HTTP_AUTHORIZATION') as $name) {
        if ($authorization === '' && isset($_SERVER[$name])) {
            $authorization = (string) $_SERVER[$name];
        }
    }
    if (preg_match('~^\s*Bearer\s+(\S+)\s*$~i', $authorization, $found)) {
        return $found[1];
    }

    return isset($_SERVER['HTTP_X_COORDINATOR_TOKEN']) ? trim((string) $_SERVER['HTTP_X_COORDINATOR_TOKEN']) : '';
}

/**
 * Checks a JWT: HS256 only, signed with the secret, from the issuer, and not expired nor valid for too long.
 *
 * @param string $token The JWT.
 * @param string $secret The HMAC key.
 * @param string $issuer The `iss` it must carry.
 * @param int $leeway How far the clocks may differ, in seconds.
 * @param int $maxLifetime How far ahead its `exp` may be, in seconds.
 * @return string Empty when it is accepted, else why not, for the log; never anything of the token.
 */
function charges_jwt_refusal($token, $secret, $issuer, $leeway, $maxLifetime)
{
    $parts = explode('.', $token);
    if (count($parts) !== 3) {
        return 'malformed';
    }

    // The algorithm is fixed: a token that names another one, "none" above all, is refused before anything else.
    $header = json_decode((string) charges_base64url_decode($parts[0]), true);
    if (!is_array($header) || !isset($header['alg']) || $header['alg'] !== 'HS256') {
        return 'not HS256';
    }

    $signature = charges_base64url_decode($parts[2]);
    $expected = hash_hmac('sha256', $parts[0] . '.' . $parts[1], $secret, true);
    if ($signature === false || !charges_same_secret($expected, $signature)) {
        return 'bad signature';
    }

    // Only a signed token's claims are read.
    $claims = json_decode((string) charges_base64url_decode($parts[1]), true);
    if (!is_array($claims)) {
        return 'malformed claims';
    }
    if (!isset($claims['iss']) || $claims['iss'] !== $issuer) {
        return 'wrong iss';
    }
    if (!isset($claims['exp']) || !is_int($claims['exp'])) {
        return 'no exp';
    }

    $now = time();
    if ($claims['exp'] < $now - $leeway) {
        return 'expired';
    }
    if ($claims['exp'] > $now + $maxLifetime + $leeway) {
        return 'exp too far ahead';
    }
    if (isset($claims['nbf']) && (!is_int($claims['nbf']) || $claims['nbf'] > $now + $leeway)) {
        return 'not yet valid';
    }
    if (isset($claims['iat']) && (!is_int($claims['iat']) || $claims['iat'] > $now + $leeway)) {
        return 'issued in the future';
    }

    return '';
}

if (strlen($JWT_SECRET) < 32) {
    error_log('unpaid charges: $JWT_SECRET at the top of the script is not filled');
    charges_answer(500, 'message', 'not_configured');
}

if (!isset($_SERVER['REQUEST_METHOD']) || $_SERVER['REQUEST_METHOD'] !== 'POST') {
    header('Allow: POST');
    charges_answer(405, 'message', 'method_not_allowed');
}

$remote = isset($_SERVER['REMOTE_ADDR']) ? $_SERVER['REMOTE_ADDR'] : '';
if (count($ALLOWED_IPS) > 0 && !in_array($remote, $ALLOWED_IPS, true)) {
    charges_answer(403, 'message', 'forbidden');
}

$token = charges_request_token();
$refusal = $token === '' ? 'no token' : charges_jwt_refusal($token, $JWT_SECRET, $JWT_ISSUER, $JWT_LEEWAY,
    $JWT_MAX_LIFETIME);
if ($refusal !== '') {
    error_log('unpaid charges: token refused: ' . $refusal);
    charges_answer(401, 'message', 'unauthorized');
}

$input = json_decode((string) @file_get_contents('php://input'), true);
$hn = is_array($input) && isset($input['hn']) && is_string($input['hn']) ? trim($input['hn']) : '';

// An HN is letters, digits, and "/", "-" or "." (ADR 0005), never longer than 32. Nothing else gets near the SQL,
// which takes it as a parameter anyway. The D modifier keeps "$" from also matching before a final newline.
if (!preg_match('~^[0-9A-Za-z/.-]{1,32}$~D', $hn)) {
    charges_answer(400, 'message', 'bad_hn');
}

// `days` is a whole number from 1; one above the limit is cut to it, so a caller cannot read further back.
$days = $DEFAULT_DAYS;
if (is_array($input) && array_key_exists('days', $input) && $input['days'] !== null) {
    if (!is_int($input['days']) || $input['days'] < 1) {
        charges_answer(400, 'message', 'bad_days');
    }
    $days = min($input['days'], $MAX_DAYS);
}

// Today and the first day by this host's clock: the caller names neither. The first day is counted from noon, so that a
// zone with daylight saving time cannot slip it by a day.
$today = date('Y-m-d');
$from = date('Y-m-d', mktime(12, 0, 0, (int) date('n'), (int) date('j') - $days, (int) date('Y')));

define('SECURITY', 1);
require_once $LIB_DIR . '/config.php';
require_once $LIB_DIR . '/mysql.php';

if (!isset($CONFIGS['server'][$HIS_CONNECTION])) {
    error_log('unpaid charges: config.php has no $CONFIGS[\'server\'] entry named in $HIS_CONNECTION');
    charges_answer(500, 'message', 'not_configured');
}

// From PHP 8.1 mysqli throws by default, and `new mysqli` in connectSQL() would end the script with an empty 500
// before mysql.php checks connect_errno. Off, mysql.php answers a failed connection as it means to, and the errors
// below are checked by hand.
if (function_exists('mysqli_report')) {
    mysqli_report(MYSQLI_REPORT_OFF);
}

// connectSQL() answers a failed connection itself, and returns the mysqli connection, set to UTF-8, so the table's
// tis620 text comes out as UTF-8.
$csql = new mysql();
$connect = $csql->connectSQL($CONFIGS['server'][$HIS_CONNECTION]);

// The user's grant is what keeps this read only. This adds to it where the server knows the statement (MySQL 5.6.5,
// MariaDB 10.0 and later); an older one refuses it, and the grant alone does.
@$connect->query('SET SESSION TRANSACTION READ ONLY');

// A prepared statement on mysql.php's connection, rather than its run_sql_return_array(): the HN and the days are
// parameters, not text in the SQL. Errors are logged by number only: their text can name the HIS's host and user.
$statement = $connect->prepare($CHARGES_SQL);
if (!$statement) {
    error_log('unpaid charges: could not prepare the statement (' . $connect->errno . ')');
    charges_answer(503, 'message', 'his_unavailable');
}
$statement->bind_param('sss', $hn, $from, $today);
if (!$statement->execute()) {
    error_log('unpaid charges: could not read the charges (' . $statement->errno . ')');
    charges_answer(503, 'message', 'his_unavailable');
}

// bind_result, not get_result: get_result needs mysqlnd, which an old PHP may not have.
$sendDate = null;
$clinic = null;
$doctor = null;
$docNo = null;
$serviceCode = null;
$money = null;
$statement->bind_result($sendDate, $clinic, $doctor, $docNo, $serviceCode, $money);
$charges = array();
while (($fetched = $statement->fetch()) === true) {
    $day = substr((string) $sendDate, 0, 10);

    // The statement stops at today already. This keeps a row from a day to come out of the answer should that change.
    if ($day > $today) {
        continue;
    }
    $amount = $money + 0;
    $code = $serviceCode === null ? '' : trim((string) $serviceCode);
    $charges[] = array(
        'sendDate' => $day,
        'clinic' => trim((string) $clinic),
        'doctor' => $doctor === null || trim((string) $doctor) === '' ? null : (int) $doctor,
        'docNo' => trim((string) $docNo),
        'serviceCode' => $code === '' ? null : $code,
        'money' => $amount == floor($amount) ? (int) $amount : (float) $amount
    );
}

// null ends the rows; false is a failure, a connection lost mid-result for one. The rows read until then are not the
// patient's charges: answered with them, the service would show less than is owed.
if ($fetched === false) {
    error_log('unpaid charges: could not read all the charges (' . $statement->errno . ')');
    charges_answer(503, 'message', 'his_unavailable');
}
$statement->close();
$csql->close_sql($connect);

charges_answer(200, 'data', array('charges' => $charges));
