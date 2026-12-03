import runpy
import unittest
from datetime import date, datetime
from pathlib import Path


LEDGER = runpy.run_path(str(Path(__file__).with_name("import-ledger.py")))
OWN = "1234567890121111"
PEER = "1234567890122222"
BANK = "农业银行"
PEER_BANK = "建设银行"
EPOCH = datetime(1899, 12, 30)


class ImportLedgerTest(unittest.TestCase):
    def setUp(self):
        self.export = LEDGER["Export"](Path(), Path(), b"synthetic test key")
        self.export.add_own(BANK, OWN)
        self.export.add_own(PEER_BANK, PEER)

    def add_record(self, number, original_overrides=None, **overrides):
        row = {
            "记录编号": str(number), "原件路径": "sample.xlsx", "原工作表": "Sheet1", "原始行号": str(number),
            "本方账号": OWN, "本方账号文本": True, "对手账号": PEER, "对手账号文本": True,
            "对手开户行": "中国建设银行测试分行", "流水类别": "银行流水", "汇总状态": "可作本行收付对账",
            "交易日期": "2025-01-02", "交易时间": "12:15:01", "币种": "人民币", "收付方向": "付",
            "原金额": "-12.34", "收付口径金额": "12.34", "银行流水号": "1234ABCD1234ABCD",
            **overrides,
        }
        original = {**row, "ownKey": row["本方账号"], **(original_overrides or {})}
        issuer = BANK if row["本方账号"] == OWN else PEER_BANK
        anchor = LEDGER["source_anchor"](issuer, row)
        self.export.anchors[anchor] = (str(number), original)
        self.export.source_states[anchor[1]] = "matched"
        self.export.process(issuer, str(number), row, EPOCH, original, original["汇总状态"])
        return self.export.retained[anchor]

    def test_time_intervals_preserve_reported_precision(self):
        interval = LEDGER["transaction_time"]
        day = date(2025, 1, 2)
        for clock, expected, span in (("", "", 86399999), ("12:15", "12:15", 59999),
                                      ("12:15:01", "12:15:01", 999), ("12:15:01.12", "12:15:01.12", 9),
                                      ("12:15:01.123", "12:15:01.123", 0)):
            with self.subTest(clock=clock):
                _, label, start, end, _ = interval(day, clock)
                self.assertEqual(label, expected)
                self.assertEqual(int(end) - int(start), span)

    def test_account_identity_requires_full_text_digits(self):
        account_id = LEDGER["account_id"]
        self.assertEqual(account_id(OWN, True), OWN)
        for value, is_text in ((OWN, False), ("1234****1111", True), ("1.234E+15", True)):
            self.assertEqual(account_id(value, is_text), "")
        self.assertEqual(self.export.peer_bank(PEER, ""), (PEER_BANK, "issuer_own_side"))
        self.assertEqual(self.export.peer_bank(PEER, "农业银行"), ("", "issuer_conflict"))

    def test_signed_debit_and_reversal_are_handled_separately(self):
        self.add_record(1)
        self.assertEqual(self.export.transfers[0][0]["amountMinor"], "1234")
        self.assertEqual(self.export.transfers[0][0]["status"], "single")
        reversal = self.add_record(2, **{"业务状态": "冲正"})
        invalid_amount = self.add_record(3, **{"收付口径金额": "0"})
        numeric_account = self.add_record(4, **{"对手账号文本": False})
        self.assertIn("reversal", reversal["quality"])
        self.assertIn("invalid_or_nonpositive_amount", invalid_amount["quality"])
        self.assertIn("missing_id", numeric_account["quality"])
        self.assertEqual(len(self.export.transfers), 1)

    def test_revisions_are_candidates_and_require_separate_review(self):
        revised = self.add_record(1, {"收付方向": "收", "原金额": "24"})
        self.assertIn("direction_revised", revised["quality"])
        self.assertIn("raw_amount_revised", revised["quality"])
        self.assertEqual(self.export.transfers[0][0]["status"], "candidate")

    def test_unique_bilateral_record_keeps_two_evidence_links(self):
        self.add_record(1)
        receiving = self.add_record(2, **{
            "本方账号": PEER, "对手账号": OWN, "对手开户行": "农业银行", "收付方向": "收", "原金额": "12.34",
        })
        self.assertEqual(self.export.certify_pairs(), {"2"})
        self.assertEqual(receiving["canonicalId"], "1")
        self.assertEqual(self.export.transfers[0][0]["status"], "paired")


if __name__ == "__main__":
    unittest.main()
