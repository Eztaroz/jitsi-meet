<?php
/**
 * The telemedicine coordinator's window on the HIS for its screen: today's appointments at the clinic codes it is sent,
 * with the patients' names, read only (ADR 0026).
 *
 * It sits beside appointments.php, on the host that serves the hospital's other HIS scripts, in the directory that
 * holds that host's config.php and mysql.php, and connects the way those scripts do: mysql.php's connectSQL() with an
 * entry of config.php's $CONFIGS['server'], the read-only replica by default. So it holds no database password of its
 * own (ADR 0023). It answers the service alone:
 *
 *     POST telemed-appointments.php         Content-Type: application/json
 *     Authorization: Bearer <JWT>           {"clinicCodes": ["GYN", "MED"]}
 *     X-Coordinator-Token: <the same JWT>
 *
 *     {"statusCode": 200, "data": {"date": "2026-11-25", "appointments": [
 *         {"hn": "<HN>", "pname": "<name>", "time_ap": "09:30", "code_ap": "GYN", "c_doct": 205}]}}
 *
 * It gives every appointment of today, in $TIME_ZONE, at those clinic codes: the HN, name, time, clinic code and doctor
 * code, and nothing else. No other day can be asked for; `date` says which day today was here. The coordinator service
 * turns the rows into appointments (coordinator/src/his.ts) and keeps them for that day only.
 *
 * The JWT is HS256, signed with $JWT_SECRET, which the coordinator holds as COORDINATOR_HIS_SECRET, the same one as for
 * appointments.php. It must carry `iss` equal to $JWT_ISSUER and an `exp` that has not passed and is no further ahead
 * than $JWT_MAX_LIFETIME seconds; the coordinator signs a new one for every request, valid for 60 seconds. Both hosts'
 * clocks must agree to within $JWT_LEEWAY seconds (NTP). The token comes in Authorization and again in
 * X-Coordinator-Token, because some PHP setups (CGI, FastCGI) do not pass Authorization to the script.
 *
 * Refusals, as the host's scripts answer them, with the same HTTP status: 405 not a POST, 403 an address not in
 * $ALLOWED_IPS, 401 no token or a refused one, 400 no clinic codes, one that is not a code, or too many of them, 503
 * the HIS could not be read, 500 $JWT_SECRET not filled. mysql.php answers a failed connection itself, with
 * {"statusCode": 500, "error": "connect_error"}.
 *
 * Fill the settings on the host only. Never commit the filled file: it holds the secret.
 * Written for PHP 5.3 and later, with mysqli, as mysql.php is.
 */

// ---- Settings: fill these on the host. ----------------------------------------------------------------------------

// The key of the JWTs: the coordinator's COORDINATOR_HIS_SECRET, the same on both sides, 32 characters at least
// (`openssl rand -hex 32`).
$JWT_SECRET = '';

// The `iss` the JWTs must carry: the coordinator's COORDINATOR_HIS_TOKEN_ISSUER.
$JWT_ISSUER = 'telemed-coordinator';

// How far the two hosts' clocks may differ, and how far ahead a JWT's `exp` may be, in seconds.
$JWT_LEEWAY = 60;
$JWT_MAX_LIFETIME = 300;

// The coordinator hosts' addresses as this host sees them, such as array('172.29.70.166'). Empty, any address may ask,
// and only the JWT keeps others out. The answer holds patients' names: fill it.
$ALLOWED_IPS = array();

// The entry of config.php's $CONFIGS['server'] to connect with. Its user needs SELECT on Mydata.Appoint, and should
// have nothing that writes.
$HIS_CONNECTION = 'HIS_REPLICATION_READONLY';

// The directory that holds the host's config.php and mysql.php.
$LIB_DIR = dirname(__FILE__);

// The day of "today" is taken in this time zone. Keep it the coordinator's COORDINATOR_TIME_ZONE.
$TIME_ZONE = 'Asia/Bangkok';

// ---- End of the settings. -----------------------------------------------------------------------------------------

// The most clinic codes one request may carry.
$MAX_CLINIC_CODES = 50;

/**
 * The statement that reads the day's appointments; {codes} becomes one "?" for each clinic code. It names its columns,
 * so nothing else about a patient is read. The coordinator service sorts again by the time it reads from TIME_AP, which
 * is text; this order only breaks its ties.
 */
$TELEMED_SQL = 'SELECT HN AS hn, PNAME AS pname, TIME_AP AS time_ap, CODE_AP AS code_ap, C_DOCT AS c_doct '
    . 'FROM Mydata.Appoint WHERE DATE_AP = ? AND CODE_AP IN ({codes}) '
    . 'ORDER BY TIME_AP, CODE_AP, C_DOCT, HN LIMIT 5000';

// A PHP warning on the page would be sent to the coordinator, and could hold the HIS's address.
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
function telemed_answer($status, $key, $value)
{
    if (function_exists('http_response_code')) {
        http_response_code($status);
    } else {
        header('X-Telemed-Status: ' . $status, true, $status);
    }

    $json = json_encode(array('statusCode' => $status, $key => $value));

    // json_encode gives false for text that is not UTF-8, such as a name the connection could not convert.
    if ($json === false) {
        error_log('telemed day appointments: could not encode the answer as JSON');
        telemed_answer(503, 'message', 'his_unavailable');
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
function telemed_same_secret($expected, $given)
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
function telemed_base64url_decode($part)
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
function telemed_request_token()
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
function telemed_jwt_refusal($token, $secret, $issuer, $leeway, $maxLifetime)
{
    $parts = explode('.', $token);
    if (count($parts) !== 3) {
        return 'malformed';
    }

    // The algorithm is fixed: a token that names another one, "none" above all, is refused before anything else.
    $header = json_decode((string) telemed_base64url_decode($parts[0]), true);
    if (!is_array($header) || !isset($header['alg']) || $header['alg'] !== 'HS256') {
        return 'not HS256';
    }

    $signature = telemed_base64url_decode($parts[2]);
    $expected = hash_hmac('sha256', $parts[0] . '.' . $parts[1], $secret, true);
    if ($signature === false || !telemed_same_secret($expected, $signature)) {
        return 'bad signature';
    }

    // Only a signed token's claims are read.
    $claims = json_decode((string) telemed_base64url_decode($parts[1]), true);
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
    error_log('telemed day appointments: $JWT_SECRET at the top of the script is not filled');
    telemed_answer(500, 'message', 'not_configured');
}

if (!isset($_SERVER['REQUEST_METHOD']) || $_SERVER['REQUEST_METHOD'] !== 'POST') {
    header('Allow: POST');
    telemed_answer(405, 'message', 'method_not_allowed');
}

$remote = isset($_SERVER['REMOTE_ADDR']) ? $_SERVER['REMOTE_ADDR'] : '';
if (count($ALLOWED_IPS) > 0 && !in_array($remote, $ALLOWED_IPS, true)) {
    telemed_answer(403, 'message', 'forbidden');
}

$token = telemed_request_token();
$refusal = $token === '' ? 'no token' : telemed_jwt_refusal($token, $JWT_SECRET, $JWT_ISSUER, $JWT_LEEWAY,
    $JWT_MAX_LIFETIME);
if ($refusal !== '') {
    error_log('telemed day appointments: token refused: ' . $refusal);
    telemed_answer(401, 'message', 'unauthorized');
}

$input = json_decode((string) @file_get_contents('php://input'), true);
$codes = is_array($input) && isset($input['clinicCodes']) && is_array($input['clinicCodes'])
    ? array_values($input['clinicCodes']) : array();

if (count($codes) === 0 || count($codes) > $MAX_CLINIC_CODES) {
    telemed_answer(400, 'message', 'bad_clinic_codes');
}

// A clinic code (CODE_AP) is up to three letters and digits. Nothing else gets near the SQL, which takes each as a
// parameter anyway. The D modifier keeps "$" from also matching before a final newline.
foreach ($codes as $code) {
    if (!is_string($code) || !preg_match('~^[0-9A-Za-z]{1,3}$~D', $code)) {
        telemed_answer(400, 'message', 'bad_clinic_codes');
    }
}

// Today by this host's clock: the caller cannot name a day.
$today = date('Y-m-d');

define('SECURITY', 1);
require_once $LIB_DIR . '/config.php';
require_once $LIB_DIR . '/mysql.php';

if (!isset($CONFIGS['server'][$HIS_CONNECTION])) {
    error_log('telemed day appointments: config.php has no $CONFIGS[\'server\'] entry named in $HIS_CONNECTION');
    telemed_answer(500, 'message', 'not_configured');
}

// From PHP 8.1 mysqli throws by default, and `new mysqli` in connectSQL() would end the script with an empty 500
// before mysql.php checks connect_errno. Off, mysql.php answers a failed connection as it means to, and the errors
// below are checked by hand.
if (function_exists('mysqli_report')) {
    mysqli_report(MYSQLI_REPORT_OFF);
}

// connectSQL() answers a failed connection itself, and returns the mysqli connection, set to UTF-8.
$csql = new mysql();
$connect = $csql->connectSQL($CONFIGS['server'][$HIS_CONNECTION]);

// The user's grant is what keeps this read only. This adds to it where the server knows the statement (MySQL 5.6.5,
// MariaDB 10.0 and later); an older one refuses it, and the grant alone does.
@$connect->query('SET SESSION TRANSACTION READ ONLY');

// A prepared statement on mysql.php's connection, rather than its run_sql_return_array(): the day and the codes are
// parameters, not text in the SQL. Errors are logged by number only: their text can name the HIS's host and user.
$sql = str_replace('{codes}', implode(', ', array_fill(0, count($codes), '?')), $TELEMED_SQL);
$statement = $connect->prepare($sql);
if (!$statement) {
    error_log('telemed day appointments: could not prepare the statement (' . $connect->errno . ')');
    telemed_answer(503, 'message', 'his_unavailable');
}

// bind_param takes its values by reference, and their number varies with the codes.
$params = array(str_repeat('s', count($codes) + 1), &$today);
foreach (array_keys($codes) as $i) {
    $params[] = &$codes[$i];
}
call_user_func_array(array($statement, 'bind_param'), $params);
if (!$statement->execute()) {
    error_log('telemed day appointments: could not read the appointments (' . $statement->errno . ')');
    telemed_answer(503, 'message', 'his_unavailable');
}

// bind_result, not get_result: get_result needs mysqlnd, which an old PHP may not have.
$hn = null;
$pname = null;
$timeAp = null;
$codeAp = null;
$cDoct = null;
$statement->bind_result($hn, $pname, $timeAp, $codeAp, $cDoct);
$appointments = array();
while (($fetched = $statement->fetch()) === true) {
    $appointments[] = array('hn' => $hn, 'pname' => $pname, 'time_ap' => $timeAp, 'code_ap' => $codeAp,
        'c_doct' => $cDoct);
}

// null ends the rows; false is a failure, a connection lost mid-result for one. The rows read until then are not the
// day: answered with them, the coordinator would replace its copy of the day with part of it.
if ($fetched === false) {
    error_log('telemed day appointments: could not read all the appointments (' . $statement->errno . ')');
    telemed_answer(503, 'message', 'his_unavailable');
}
$statement->close();
$csql->close_sql($connect);

telemed_answer(200, 'data', array('date' => $today, 'appointments' => $appointments));
