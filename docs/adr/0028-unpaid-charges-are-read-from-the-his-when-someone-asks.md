---
status: accepted
---

# A patient's unpaid charges are read from the HIS through a script, when someone asks

The payment service (ADR 0027) shows a patient what they owe from the HIS's own record of charges, `OPD.Allmoney`, and never from an amount a nurse types: the HIS is where the charges are made, and the doctor does not order through this system. Hospital policy does not let an outside system connect to the HIS's database (ADR 0023), so a third script on the same host, `charges.php`, answers for one HN with that patient's unpaid charges: the rows with `PAY = 'N'` and a `SENDDATE` from a number of days back (seven by default, set by the service) up to today in the script's own time zone, and of those rows only `SENDDATE`, `C_OPD`, `C_DOCT`, `DOCNO`, `SER_CODE` and `MONEY`. A date after today, such as the `2999-01-01` the table holds for some rows, is not read. The script follows ADR 0023 in everything else: the host, the read-only replica, a JWT that lasts a minute, a prepared statement, the HN in a POST body, and errors logged by number only.

The charges are grouped by clinic (`C_OPD`) and day (`SENDDATE`): the charges of one clinic on one day are paid together. `C_OPD` uses the same codes as `Appoint.CODE_AP`, so an encounter's charges are the group of its HN, its clinic's `hisCodes` and its day, the same three parts as its visit number (ADR 0019).

The service reads the script **only when someone asks**, never in a loop: when a patient opens the page, when they ask it to look again (once a minute at most for an HN), and when a coordinator opens a patient's details. An answer is kept for a minute, so that several asks in a row read the HIS once. Once a slip is sent, the charges it pays, with their `DOCNO`, are kept with it, and the HIS is not read again for them.

## Considered options

- **The nurse types the amount in aftercare.** Rejected: the HIS already has it, and a second record of it would drift.
- **Ask the HIS every few minutes for every patient**, as ADR 0026 does for the day's appointments. Rejected: a charge is needed only when someone is looking at it, and the HIS's load should not grow with nothing to show for it.
- **A list of payment clinic codes of its own.** Rejected: the clinics' `hisCodes` are the same codes.
- **Charges of any age.** Rejected: an old unpaid row is more likely forgotten than owed, and a shorter range reads less. The page lets the patient narrow it further.

## Consequences

- The script's host gets a third script, and the replica's user reads `OPD.Allmoney`: ask the HIS's owner whether that needs a grant.
- A leaked secret tells a known patient's unpaid charges of the last days, beyond what ADR 0023 allowed. The secret stays the stack's secret.
- A charge paid at the counter while a slip waits (`PAY` becomes `Y`) no longer shows; finance settles the slip that covered it.
- `MONEY` is in whole baht.
