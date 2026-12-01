<?php
/**
 * The telemedicine coordinator's window on the HIS: a patient's appointments today, read only (ADR 0023).
 *
 * Hospital policy does not let the coordinator service connect to the HIS's database. This one file goes on a host
 * that may, and answers the service alone:
 *
 *     POST appointments.php            Content-Type: application/x-www-form-urlencoded
 *     X-Coordinator-Secret: <secret>   hn=<HN>
 *
 *     200 {"appointments": [{"date_ap": "2026-11-25", "time_ap": "09:30", "code_ap": "GYN", "c_doct": 205}]}
 *
 * It gives the HN's appointments of today, in $TIME_ZONE, and nothing else: no name or other detail of the patient is
 * read, and no other day can be asked for. The HN comes in the body, not the address, so the web server's access log
 * does not keep it. The coordinator service turns the rows into appointments (coordinator/src/his.ts).
 *
 * Errors: 405 not a POST, 403 an address not in $ALLOWED_IPS, 401 a wrong secret, 400 no HN or not one,
 * 503 the HIS could not be read, 500 the settings below are not filled. None of them says more.
 *
 * Fill the settings on the host only. Never commit the filled file: it holds the HIS user's password and the secret.
 * Written for PHP 5.3 and later, with the mysqli extension, so that an old host runs it as it is.
 */

// ---- Settings: fill these on the host. ----------------------------------------------------------------------------

// The HIS's MariaDB or MySQL, and a user given SELECT on the appointments table and nothing else.
$HIS_HOST = '';
$HIS_PORT = 3306;
$HIS_DATABASE = 'Mydata';
$HIS_USER = '';
$HIS_PASSWORD = '';

// The coordinator's COORDINATOR_HIS_SECRET, the same on both sides: 32 characters at least (`openssl rand -hex 32`).
$SHARED_SECRET = '';

// The coordinator hosts' addresses as this host sees them, such as array('172.29.70.166'). Empty, any address may ask,
// and only the secret keeps others out.
$ALLOWED_IPS = array();

// The day of "today" is taken in this time zone.
$TIME_ZONE = 'Asia/Bangkok';

// ---- End of the settings. -----------------------------------------------------------------------------------------

/**
 * The statement that reads the appointments. It names its columns, so no name or other detail of the patient is read,
 * and orders them by TIME_AP, with an appointment with no time last. TIME_AP is text, so this puts "13:00" before
 * "9:30": the coordinator service sorts again by the time it reads, and this order only breaks its ties.
 */
$APPOINTMENTS_SQL = 'SELECT DATE_FORMAT(DATE_AP, \'%Y-%m-%d\') AS date_ap, TIME_AP AS time_ap, '
    . 'CODE_AP AS code_ap, C_DOCT AS c_doct FROM Appoint WHERE HN = ? AND DATE_AP = ? '
    . 'ORDER BY TIME_AP IS NULL OR TIME_AP = \'\', TIME_AP, CODE_AP, C_DOCT LIMIT 50';

// A PHP warning on the page would be sent to the coordinator, and could hold the HIS's address.
ini_set('display_errors', '0');
@set_time_limit(20);

/**
 * Sends the answer and stops.
 *
 * @param int $status The HTTP status.
 * @param array $body The JSON body.
 */
function telemed_answer($status, $body)
{
    if (function_exists('http_response_code')) {
        http_response_code($status);
    } else {
        header('X-Telemed-Status: ' . $status, true, $status);
    }
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($body);
    exit;
}

/**
 * Compares the secrets in a time that does not tell how much of them matched.
 *
 * @param string $expected The secret in the settings.
 * @param string $given The secret the request sent.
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

if ($HIS_HOST === '' || $HIS_USER === '' || strlen($SHARED_SECRET) < 32) {
    error_log('telemed appointments: the settings at the top of the script are not filled');
    telemed_answer(500, array('error' => 'not_configured'));
}

if (!isset($_SERVER['REQUEST_METHOD']) || $_SERVER['REQUEST_METHOD'] !== 'POST') {
    header('Allow: POST');
    telemed_answer(405, array('error' => 'method_not_allowed'));
}

$remote = isset($_SERVER['REMOTE_ADDR']) ? $_SERVER['REMOTE_ADDR'] : '';
if (count($ALLOWED_IPS) > 0 && !in_array($remote, $ALLOWED_IPS, true)) {
    telemed_answer(403, array('error' => 'forbidden'));
}

$given = isset($_SERVER['HTTP_X_COORDINATOR_SECRET']) ? (string) $_SERVER['HTTP_X_COORDINATOR_SECRET'] : '';
if (!telemed_same_secret($SHARED_SECRET, $given)) {
    telemed_answer(401, array('error' => 'unauthorized'));
}

$hn = isset($_POST['hn']) && is_string($_POST['hn']) ? trim($_POST['hn']) : '';

// PHP before 5.4 may escape quotes in the request: an HN has none, and an escaped one is refused below anyway.
// An HN is letters, digits, and "/", "-" or "." (ADR 0005), never longer than 32.
if (!preg_match('~^[0-9A-Za-z/.-]{1,32}$~', $hn)) {
    telemed_answer(400, array('error' => 'bad_hn'));
}

date_default_timezone_set($TIME_ZONE);
$today = date('Y-m-d');

if (function_exists('mysqli_report')) {
    mysqli_report(MYSQLI_REPORT_OFF);
}
$db = mysqli_init();
mysqli_options($db, MYSQLI_OPT_CONNECT_TIMEOUT, 10);
if (defined('MYSQLI_OPT_READ_TIMEOUT')) {
    mysqli_options($db, MYSQLI_OPT_READ_TIMEOUT, 10);
}

// The errors are logged by number only: their text can name the HIS's host and user.
if (!@mysqli_real_connect($db, $HIS_HOST, $HIS_USER, $HIS_PASSWORD, $HIS_DATABASE, (int) $HIS_PORT)) {
    error_log('telemed appointments: could not connect to the HIS (' . mysqli_connect_errno() . ')');
    telemed_answer(503, array('error' => 'his_unavailable'));
}
mysqli_set_charset($db, 'utf8');

// The user's grant is what keeps this read only. This adds to it where the server knows the statement (MySQL 5.6.5,
// MariaDB 10.0 and later); an older one refuses it, and the grant alone does.
@mysqli_query($db, 'SET SESSION TRANSACTION READ ONLY');

$statement = mysqli_prepare($db, $APPOINTMENTS_SQL);
if (!$statement) {
    error_log('telemed appointments: could not prepare the statement (' . mysqli_errno($db) . ')');
    telemed_answer(503, array('error' => 'his_unavailable'));
}
mysqli_stmt_bind_param($statement, 'ss', $hn, $today);
if (!mysqli_stmt_execute($statement)) {
    error_log('telemed appointments: could not read the appointments (' . mysqli_stmt_errno($statement) . ')');
    telemed_answer(503, array('error' => 'his_unavailable'));
}

// bind_result, not get_result: get_result needs mysqlnd, which an old PHP may not have.
$dateAp = null;
$timeAp = null;
$codeAp = null;
$cDoct = null;
mysqli_stmt_bind_result($statement, $dateAp, $timeAp, $codeAp, $cDoct);
$appointments = array();
while (mysqli_stmt_fetch($statement)) {
    $appointments[] = array('date_ap' => $dateAp, 'time_ap' => $timeAp, 'code_ap' => $codeAp, 'c_doct' => $cDoct);
}
mysqli_stmt_close($statement);
mysqli_close($db);

$json = json_encode(array('appointments' => $appointments));

// json_encode gives false for text that is not UTF-8, such as a TIME_AP the connection could not convert.
if ($json === false) {
    error_log('telemed appointments: could not encode the appointments as JSON');
    telemed_answer(503, array('error' => 'his_unavailable'));
}

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
echo $json;
