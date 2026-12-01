<?php
/**
 * The telemedicine coordinator's window on the HIS: a patient's appointments today, read only (ADR 0023).
 *
 * Hospital policy does not let the coordinator service connect to the HIS's database. This one file goes on the host
 * that serves the hospital's other HIS scripts, in the directory that holds that host's config.php and mysql.php, and
 * connects the way those scripts do: mysql.php's connectSQL() with an entry of config.php's $CONFIGS['server'], the
 * read-only replica by default. So it holds no database password of its own. It answers the service alone:
 *
 *     POST appointments.php                 Content-Type: application/json
 *     Authorization: Bearer <JWT>           {"hn": "<HN>"}
 *     X-Coordinator-Token: <the same JWT>
 *
 *     {"statusCode": 200, "data": {"appointments": [
 *         {"date_ap": "2026-11-25", "time_ap": "09:30", "code_ap": "GYN", "c_doct": 205}]}}
 *
 * It gives the HN's appointments of today, in $TIME_ZONE, and nothing else: no name or other detail of the patient is
 * read, and no other day can be asked for. The HN comes in the body, not the address, so the web server's access log
 * does not keep it. The coordinator service turns the rows into appointments (coordinator/src/his.ts).
 *
 * The JWT is HS256, signed with $JWT_SECRET, which the coordinator holds as COORDINATOR_HIS_SECRET. It must carry
 * `iss` equal to $JWT_ISSUER and an `exp` that has not passed and is no further ahead than $JWT_MAX_LIFETIME seconds;
 * the coordinator signs a new one for every request, valid for 60 seconds. Both hosts' clocks must agree to within
 * $JWT_LEEWAY seconds (NTP). The token comes in Authorization and again in X-Coordinator-Token, because some PHP setups
 * (CGI, FastCGI) do not pass Authorization to the script.
 *
 * Refusals, as the host's scripts answer them, with the same HTTP status: 405 not a POST, 403 an address not in
 * $ALLOWED_IPS, 401 no token or a refused one, 400 no HN or not one, 503 the HIS could not be read, 500 $JWT_SECRET
 * not filled. mysql.php answers a failed connection itself, with {"statusCode": 500, "error": "connect_error"}.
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
// and only the JWT keeps others out.
$ALLOWED_IPS = array();

// The entry of config.php's $CONFIGS['server'] to connect with. Its user needs SELECT on Mydata.Appoint, and should
// have nothing that writes.
$HIS_CONNECTION = 'HIS_REPLICATION_READONLY';

// The directory that holds the host's config.php and mysql.php.
$LIB_DIR = dirname(__FILE__);

// The day of "today" is taken in this time zone.
$TIME_ZONE = 'Asia/Bangkok';

// ---- End of the settings. -----------------------------------------------------------------------------------------

/**
 * The statement that reads the appointments. It names its columns, so no name or other detail of the patient is read,
 * and orders them by TIME_AP, with an appointment with no time last. TIME_AP is text, so this puts "13:00" before
 * "9:30": the coordinator service sorts again by the time it reads, and this order only breaks its ties.
 */
$APPOINTMENTS_SQL = 'SELECT DATE_FORMAT(DATE_AP, \'%Y-%m-%d\') AS date_ap, TIME_AP AS time_ap, '
    . 'CODE_AP AS code_ap, C_DOCT AS c_doct FROM Mydata.Appoint WHERE HN = ? AND DATE_AP = ? '
    . 'ORDER BY TIME_AP IS NULL OR TIME_AP = \'\', TIME_AP, CODE_AP, C_DOCT LIMIT 50';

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

    // json_encode gives false for text that is not UTF-8, such as a TIME_AP the connection could not convert.
    if ($json === false) {
        error_log('telemed appointments: could not encode the answer as JSON');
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
    error_log('telemed appointments: $JWT_SECRET at the top of the script is not filled');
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
    error_log('telemed appointments: token refused: ' . $refusal);
    telemed_answer(401, 'message', 'unauthorized');
}

$input = json_decode((string) @file_get_contents('php://input'), true);
$hn = is_array($input) && isset($input['hn']) && is_string($input['hn']) ? trim($input['hn']) : '';

// An HN is letters, digits, and "/", "-" or "." (ADR 0005), never longer than 32. Nothing else gets near the SQL,
// which takes it as a parameter anyway.
if (!preg_match('~^[0-9A-Za-z/.-]{1,32}$~', $hn)) {
    telemed_answer(400, 'message', 'bad_hn');
}

$today = date('Y-m-d');

define('SECURITY', 1);
require_once $LIB_DIR . '/config.php';
require_once $LIB_DIR . '/mysql.php';

if (!isset($CONFIGS['server'][$HIS_CONNECTION])) {
    error_log('telemed appointments: config.php has no $CONFIGS[\'server\'] entry named in $HIS_CONNECTION');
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

// A prepared statement on mysql.php's connection, rather than its run_sql_return_array(): the HN is a parameter, not
// text in the SQL. Errors are logged by number only: their text can name the HIS's host and user.
$statement = $connect->prepare($APPOINTMENTS_SQL);
if (!$statement) {
    error_log('telemed appointments: could not prepare the statement (' . $connect->errno . ')');
    telemed_answer(503, 'message', 'his_unavailable');
}
$statement->bind_param('ss', $hn, $today);
if (!$statement->execute()) {
    error_log('telemed appointments: could not read the appointments (' . $statement->errno . ')');
    telemed_answer(503, 'message', 'his_unavailable');
}

// bind_result, not get_result: get_result needs mysqlnd, which an old PHP may not have.
$dateAp = null;
$timeAp = null;
$codeAp = null;
$cDoct = null;
$statement->bind_result($dateAp, $timeAp, $codeAp, $cDoct);
$appointments = array();
while ($statement->fetch()) {
    $appointments[] = array('date_ap' => $dateAp, 'time_ap' => $timeAp, 'code_ap' => $codeAp, 'c_doct' => $cDoct);
}
$statement->close();
$csql->close_sql($connect);

telemed_answer(200, 'data', array('appointments' => $appointments));
