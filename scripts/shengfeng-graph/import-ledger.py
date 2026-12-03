"""Build masked, local graph input and provenance CSVs from the case ledgers."""

import argparse
import csv
import hashlib
import hmac
import json
import ntpath
import posixpath
import re
import secrets
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import date, datetime, timedelta, time
from decimal import Decimal, InvalidOperation
from pathlib import Path
from zipfile import ZipFile
from zoneinfo import ZoneInfo

from lxml import etree


REVISION = "D分析过程_修订版"
ANALYSIS = "全库银行流水 - 去重修复版.xlsx"
ORIGINAL = "全库银行流水.xlsx"
XLS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
REL = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
ZONE = ZoneInfo("Asia/Shanghai")
BANKS = {
    "农业发展银行": ("中国农业发展银行", "农业发展银行", "农发行"),
    "农业银行": ("中国农业银行", "农业银行", "农行"),
    "建设银行": ("中国建设银行", "建设银行", "建行"),
    "工商银行": ("中国工商银行", "工商银行", "工行"),
    "中国银行": ("中国银行", "中行"),
    "乐山商业银行": ("乐山市商业银行", "乐山商业银行", "乐商行"),
    "眉山农商行": ("眉山农村商业银行", "眉山农商银行", "眉山农商行"),
    "民生银行": ("中国民生银行", "民生银行"),
    "兴业银行": ("兴业银行",),
    "四川银行": ("四川银行",),
    "邮政储蓄银行": ("中国邮政储蓄银行", "邮政储蓄银行", "邮储银行"),
    "成都银行": ("成都银行",),
    "长城华西银行": ("长城华西银行",),
    "招商银行": ("招商银行", "招行"),
    "四川农信": ("四川省农村信用社", "四川农村信用社", "四川农信"),
    "贵阳银行": ("贵阳银行",),
    "天府银行": ("四川天府银行", "天府银行"),
}
BANK_PREFIXES = sorted(
    ((alias, bank) for bank, aliases in BANKS.items() for alias in aliases),
    key=lambda item: -len(item[0]),
)
CURRENCIES = {
    "CNY": "CNY", "RMB": "CNY", "人民币": "CNY", "人民币元": "CNY", "156": "CNY",
    "HKD": "HKD", "港币": "HKD", "港元": "HKD", "344": "HKD",
    "USD": "USD", "美元": "USD", "840": "USD",
    "EUR": "EUR", "欧元": "EUR", "978": "EUR",
    "GBP": "GBP", "英镑": "GBP", "826": "GBP",
    "JPY": "JPY", "日元": "JPY", "392": "JPY",
}
COLUMN = re.compile(r"^[A-Z]+")
MONEY = re.compile(r"[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?")
NEEDED = {
    "记录编号", "原件路径", "原工作表", "原始行号", "PDF原件路径", "PDF页", "PDF页内序号", "流水类别",
    "汇总状态", "重复标记", "保留记录编号", "收付方向", "原金额", "收付口径金额", "币种",
    "本方账号", "本方户名", "对手账号", "对手开户行", "交易日期", "交易时间",
    "冲正或状态标志", "业务状态", "银行流水号", "方向依据", "对手补充依据", "本次修订依据",
    "对手附表路径", "对手附表工作表", "对手附表原始行号", "交易后余额",
}
REQUIRED = {"记录编号", "原件路径", "原工作表", "原始行号", "本方账号", "对手账号", "原金额", "收付方向", "流水类别", "汇总状态"}
ACCOUNT_COLUMNS = ("key", "bank", "masked", "label", "hasOwnEvidence", "subjectKey", "subjectLabel")
TRANSFER_COLUMNS = ("id", "from", "to", "date", "time", "timeStart", "timeEnd", "timePrecision", "currency", "amountMinor", "status", "evidenceId")
EVIDENCE_COLUMNS = (
    "id", "recordNo", "bank", "sourcePath", "sourceSheet", "sourceRow", "pdfPath", "pdfPage", "pdfRow",
    "kind", "summaryStatus", "duplicateFlag", "direction", "rawAmount", "canonicalId", "analysisIncluded", "quality",
    "ledgerRow", "analysisRow", "directionBasis", "counterpartyBasis", "selectedAmount", "currency",
    "counterpartyPath", "counterpartySheet", "counterpartyRow", "sourceHashState", "date", "time", "balance",
)


def clean(value):
    return str(value or "").strip()


def stable_id(*parts):
    payload = json.dumps(parts, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def safe_path(value):
    value = clean(value).replace("/", "\\")
    if not value:
        return ""
    normalized = ntpath.normpath(value)
    marker = "\\b解析后的数据\\"
    index = normalized.lower().find(marker)
    if index >= 0:
        normalized = normalized[index + len(marker):]
    prefix = "b解析后的数据\\"
    if normalized.lower().startswith(prefix):
        normalized = normalized[len(prefix):]
    if ntpath.isabs(normalized) or ntpath.splitdrive(normalized)[0] or normalized in {".", ".."} or normalized.startswith("..\\"):
        raise ValueError("Source reference is outside the recorded evidence directory.")
    return normalized


def digest_file(file):
    with file.open("rb") as data:
        return hashlib.file_digest(data, "sha256").hexdigest()


def source_anchor(bank, row):
    return (bank, ntpath.normcase(safe_path(row["原件路径"])), clean(row["原工作表"]), clean(row["原始行号"]))


def compound_anchor(bank, value):
    path, sheet, row = value.rsplit("｜", 2)
    return (bank, ntpath.normcase(safe_path(path)), clean(sheet), clean(row))


def remove_element(element):
    element.clear()
    parent = element.getparent()
    while element.getprevious() is not None:
        del parent[0]


def workbook_rows(file):
    with ZipFile(file) as archive:
        root = etree.fromstring(archive.read("xl/workbook.xml"))
        properties = root.find(XLS + "workbookPr")
        excel_epoch = datetime(1904, 1, 1) if properties is not None and properties.get("date1904") in {"1", "true"} else datetime(1899, 12, 30)
        relations = {
            relation.get("Id"): relation.get("Target")
            for relation in etree.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
        }
        shared = []
        if "xl/sharedStrings.xml" in archive.namelist():
            with archive.open("xl/sharedStrings.xml") as source:
                for _, item in etree.iterparse(source, tag=XLS + "si", no_network=True, resolve_entities=False):
                    shared.append("".join(text.text or "" for text in item.iter(XLS + "t")))
                    remove_element(item)

        def value(cell):
            kind = cell.get("t")
            if kind == "inlineStr":
                return "".join(text.text or "" for text in cell.iter(XLS + "t")), True
            raw = cell.findtext(XLS + "v") or ""
            return (shared[int(raw)], True) if kind == "s" else (raw, kind == "str")

        for sheet in root.find(XLS + "sheets"):
            bank = sheet.get("name")
            if bank not in BANKS:
                raise ValueError("Unexpected bank sheet in case ledger.")
            target = relations[sheet.get(REL + "id")]
            target = target.lstrip("/") if target.startswith("/") else posixpath.normpath("xl/" + target)
            if not re.fullmatch(r"xl/worksheets/sheet\d+\.xml", target):
                raise ValueError("Unexpected worksheet relationship.")
            columns = {}
            with archive.open(target) as source:
                for _, row in etree.iterparse(source, tag=XLS + "row", no_network=True, resolve_entities=False):
                    number = row.get("r")
                    if number == "1":
                        for cell in row.iterchildren(XLS + "c"):
                            header, _ = value(cell)
                            if header in NEEDED:
                                if header in columns.values():
                                    raise ValueError("Duplicate header in case ledger.")
                                columns[COLUMN.match(cell.get("r")).group()] = header
                        if not REQUIRED.issubset(columns.values()):
                            raise ValueError("Required case ledger columns are absent.")
                    else:
                        result = {}
                        for cell in row.iterchildren(XLS + "c"):
                            field = columns.get(cell.get("r")[:-len(number)])
                            if field:
                                cell_value, is_text = value(cell)
                                result[field] = cell_value
                                if field in ("本方账号", "对手账号"):
                                    result[field + "文本"] = is_text
                        if result.get("记录编号"):
                            yield bank, number, result, excel_epoch
                    remove_element(row)


def account_id(value, text):
    # Spreadsheet numeric cells can lose leading zeros or digits before export.
    value = clean(value)
    if not text or not re.fullmatch(r"[0-9]{8,34}", value) or len(set(value)) < 2:
        return ""
    return value


def issuer(value):
    value = re.sub(r"\s+", "", clean(value))
    if not value:
        return ""
    matches = [bank for alias, bank in BANK_PREFIXES if value.startswith(alias)]
    if matches:
        return matches[0]
    return ""


def transaction_date(value, epoch):
    value = clean(value).replace("/", "-")
    if re.fullmatch(r"\d{8}", value):
        value = f"{value[:4]}-{value[4:6]}-{value[6:]}"
    try:
        if re.fullmatch(r"\d+(?:\.0+)?", value):
            actual = (epoch + timedelta(days=int(Decimal(value)))).date()
        else:
            actual = date.fromisoformat(value.split("T", 1)[0])
        return actual if 1990 <= actual.year <= 2100 else None
    except (ValueError, InvalidOperation, OverflowError):
        return None


def transaction_time(actual, value):
    if actual is None:
        return "", "", "", "", ""
    raw = clean(value)
    precision = ""
    fraction_digits = 0
    clock = time()
    if raw:
        match = re.fullmatch(r"(\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?", raw)
        if match:
            h, m, s, fraction = match.groups()
            try:
                clock = time(int(h), int(m), int(s or "0"), int((fraction or "").ljust(6, "0")))
                precision = "second" if s else "minute"
                fraction_digits = len(fraction or "")
            except ValueError:
                pass
        elif re.fullmatch(r"0\.\d+", raw):
            seconds = Decimal(raw) * 86400
            rounded = seconds.to_integral_value()
            if abs(rounded - seconds) < Decimal("0.00001") and 0 <= rounded < 86400:
                whole = int(rounded)
                clock = time(whole // 3600, whole // 60 % 60, whole % 60)
                # Excel numeric-time display precision is unknown in the source field.
                precision = "minute" if clock.second == 0 else "second"
    if not precision:
        clock = time()
        precision = "day"
    instant = round(datetime.combine(actual, clock, ZONE).timestamp() * 1000)
    if precision == "day":
        span = round(datetime.combine(actual + timedelta(days=1), time(), ZONE).timestamp() * 1000) - instant - 1
        label = ""
    elif precision == "minute":
        span = 59999
        label = clock.isoformat(timespec="minutes")
    else:
        span = 10 ** (3 - fraction_digits) - 1
        label = clock.isoformat(timespec="milliseconds")[:9 + fraction_digits] if fraction_digits else clock.isoformat(timespec="seconds")
    return actual.isoformat(), label, str(instant), str(instant + span), precision


def monetary(raw):
    value = clean(raw)
    if not MONEY.fullmatch(value):
        return None
    amount = Decimal(value.replace(",", ""))
    return amount if amount.is_finite() else None


def units(amount, currency):
    if amount is None or not currency:
        return None
    scaled = amount * (1 if currency == "JPY" else 100)
    if scaled != scaled.to_integral_value() or abs(scaled) >= 2**63:
        return None
    return int(scaled)


def csv_rows(file):
    if file.exists():
        with file.open(encoding="utf-8-sig", newline="") as source:
            yield from csv.DictReader(source)


def locate_audits(revision, by_anchor):
    audit = {}
    cutoff = revision / "备份"
    for row in csv_rows(cutoff / "全库银行流水 - 去重核对清单.csv"):
        if row["处理状态"] != "确认删除":
            continue
        old = tuple(clean(row[key]) for key in ("银行", "原件路径", "原工作表", "原件行号"))
        kept = tuple(clean(row[key]) for key in ("对照银行", "对照原件路径", "对照原工作表", "对照原件行号"))
        audit[(old[0], ntpath.normcase(safe_path(old[1])), old[2], old[3])] = (kept[0], ntpath.normcase(safe_path(kept[1])), kept[2], kept[3])
    for row in csv_rows(cutoff / "全库银行流水 - 逐笔归并核对.csv"):
        if row["动作"] not in {"建行归并", "跨表归并"}:
            continue
        audit[compound_anchor(row["对照银行"], row["对照行原件"])] = compound_anchor(row["保留银行"], row["保留行原件"])

    def resolve(anchor):
        walked = set()
        while anchor in audit and anchor not in walked:
            walked.add(anchor)
            anchor = audit[anchor]
        return by_anchor.get(anchor)

    return resolve


@dataclass
class Export:
    output: Path
    case_root: Path
    secret: bytes

    def __post_init__(self):
        self.accounts = {}
        self.own_issuers = defaultdict(set)
        self.account_aliases = {}
        self.anchors = {}
        self.record_lookups = {}
        self.retained = {}
        self.transfers = []
        self.source_states = {}
        self.subjects = {}
        self.counts = Counter()

    def account(self, bank, number):
        key = hmac.new(self.secret, f"{bank}\0{number}".encode(), hashlib.sha256).hexdigest()
        if key not in self.accounts:
            masked = f"尾号 {number[-4:]}"
            subject = self.subjects.get((bank, number), "")
            self.accounts[key] = {
                "key": key, "bank": bank, "masked": masked, "label": f"{bank} · {masked}",
                "hasOwnEvidence": "true" if bank in self.own_issuers[number] else "false",
                "subjectKey": stable_id("verified-case-subject", subject) if subject else "",
                "subjectLabel": subject,
            }
        return key

    def read_sources(self, revision):
        for record in csv_rows(revision / "全库" / "全库来源登记.csv"):
            relative = safe_path(record["原件相对路径"])
            key = ntpath.normcase(relative)
            if key in self.source_states:
                continue
            file = self.case_root / "B解析后的数据" / Path(relative)
            state = "matched" if file.is_file() and digest_file(file) == record["SHA256"].lower() else "changed" if file.is_file() else "missing"
            self.source_states[key] = state
            self.counts[f"registered_{state}"] += 1

    def add_own(self, bank, number):
        if number:
            self.own_issuers[number].add(bank)

    def resolve_issuer_aliases(self, revision):
        # A bank-sheet alias requires exact own-side agreement in the acknowledged
        # cross-table merge audit. Similar names or matching suffixes are insufficient.
        aliases = defaultdict(set)
        for record in csv_rows(revision / "备份" / "全库银行流水 - 逐笔归并核对.csv"):
            if record["动作"] != "跨表归并":
                continue
            old = compound_anchor(record["对照银行"], record["对照行原件"])
            kept = compound_anchor(record["保留银行"], record["保留行原件"])
            if old not in self.anchors or kept not in self.anchors or old[0] == kept[0]:
                continue
            previous = self.anchors[old][1]
            retained = self.anchors[kept][1]
            number = previous["ownKey"]
            if number and number == retained["ownKey"]:
                aliases[(old[0], number)].add(kept[0])
        for (old_bank, number), values in aliases.items():
            if len(values) == 1:
                new_bank = next(iter(values))
                self.account_aliases[(old_bank, number)] = new_bank
                self.own_issuers[number].discard(old_bank)
                self.own_issuers[number].add(new_bank)
        self.counts["confirmed_issuer_aliases"] = len(self.account_aliases)

    def add_subjects(self):
        registry = self.case_root / "C中间件" / "shengfeng_accs.json"
        if not registry.is_file():
            return
        records = json.loads(registry.read_text(encoding="utf-8-sig"))
        for number, record in records.items():
            banks = self.own_issuers.get(account_id(number, True), set())
            subject = clean(record.get("name"))
            stated = {self.account_aliases.get((issuer(bank), number), issuer(bank)) for bank in record.get("bank", [])}
            if len(banks) == 1 and banks.issubset(stated) and subject:
                self.subjects[(next(iter(banks)), number)] = subject

    def peer_bank(self, number, bank_label):
        explicit_bank = issuer(bank_label)
        explicit = self.account_aliases.get((explicit_bank, number), explicit_bank)
        known = self.own_issuers.get(number, set())
        if explicit:
            if known and explicit not in known:
                return "", "issuer_conflict"
            return explicit, "issuer_explicit"
        if len(known) == 1:
            return next(iter(known)), "issuer_own_side" if not bank_label else "issuer_label_unrecognized"
        return "", "issuer_ambiguous" if len(known) > 1 else "issuer_missing"

    def process(self, bank, loc, row, epoch, full_row, full_state):
        """Keep every retained record as evidence, and produce only traceable transfer edges."""
        anchor = source_anchor(bank, row)
        evidence_id, _ = self.anchors[anchor]
        source_path = safe_path(row.get("原件路径"))
        source_state = self.source_states.get(ntpath.normcase(source_path), "unregistered")
        pdf_path = safe_path(row.get("PDF原件路径"))
        supplement = safe_path(row.get("对手附表路径"))
        date_text, time_text, start, end, precision = transaction_time(transaction_date(row.get("交易日期"), epoch), row.get("交易时间"))
        currency = CURRENCIES.get(clean(row.get("币种")).upper(), "")
        metric_raw = clean(row.get("收付口径金额"))
        raw = monetary(row.get("原金额"))
        metric = monetary(metric_raw) if metric_raw else raw
        amount = units(metric, currency)
        direction = clean(row.get("收付方向"))
        state = clean(row.get("汇总状态"))
        kind = clean(row.get("流水类别"))
        own = account_id(row.get("本方账号"), row.get("本方账号文本"))
        peer = account_id(row.get("对手账号"), row.get("对手账号文本"))
        bank_label = clean(row.get("对手开户行"))
        peer_bank, peer_basis = self.peer_bank(peer, bank_label)
        flags = []
        if source_state != "matched":
            flags.append("source_" + source_state)
        if pdf_path and self.source_states.get(ntpath.normcase(pdf_path), "unregistered") != "matched":
            flags.append("pdf_source_unverified")
        if supplement and self.source_states.get(ntpath.normcase(supplement), "unregistered") != "matched":
            flags.append("supplement_source_unverified")
        if state == "重复候选待核":
            flags.append("duplicate_candidate")
        if full_row.get("对手账号") != clean(row.get("对手账号")) or supplement:
            flags.append("counterparty_supplemented")
        if full_row.get("对手开户行") != bank_label:
            flags.append("issuer_supplemented")
        if full_row.get("本方账号") != clean(row.get("本方账号")) or full_row.get("ownKey") != own:
            flags.append("own_account_revised")
        if full_row.get("收付方向") != direction:
            flags.append("direction_revised")
        if monetary(full_row.get("原金额")) != raw:
            flags.append("raw_amount_revised")
        if full_state != state:
            flags.append("state_revised")
        if peer_basis == "issuer_label_unrecognized":
            flags.append(peer_basis)
        issues = {
            "non_bank_record": kind != "银行流水",
            "state_not_transfer": state not in {"可作本行收付对账", "重复候选待核"},
            "missing_id": not own or not peer,
            "unresolved_issuer": not peer_bank,
            "no_direction": direction not in {"收", "付"},
            "invalid_date": not start,
            "unknown_currency": not currency,
            "invalid_or_nonpositive_amount": amount is None or amount <= 0 or (not metric_raw and (raw is None or raw <= 0)),
            "reversal": bool(re.search(r"冲正|冲销|撤销|失败|退汇", clean(row.get("冲正或状态标志")) + clean(row.get("业务状态")))),
        }
        omitted = [reason for reason, applies in issues.items() if applies]
        for reason in omitted:
            self.counts[f"excluded_{reason}"] += 1
        quality = ";".join(omitted + flags)
        self.retained[anchor] = {
            "analysisRow": loc, "selectedAmount": str(metric) if metric is not None else "", "currency": currency,
            "quality": quality, "counterpartyBasis": clean(row.get("对手补充依据")) or peer_basis,
            "counterpartyPath": supplement, "counterpartySheet": clean(row.get("对手附表工作表")),
            "counterpartyRow": clean(row.get("对手附表原始行号")),
        }
        if own:
            own_key = self.account(self.account_aliases.get((bank, own), bank), own)
        if omitted:
            self.counts["retained_evidence_only"] += 1
            return
        peer_key = self.account(peer_bank, peer)
        payer, payee = (own_key, peer_key) if direction == "付" else (peer_key, own_key)
        if payer == payee:
            self.retained[anchor]["quality"] = ";".join(filter(None, (quality, "self_movement")))
            self.counts["self_movement_evidence_only"] += 1
            return
        serial = clean(row.get("银行流水号"))
        transfer = {
            "id": evidence_id, "from": payer, "to": payee, "date": date_text, "time": time_text,
            "timeStart": start, "timeEnd": end, "timePrecision": precision, "currency": currency,
            "amountMinor": str(amount), "status": "candidate" if flags else "single",
            "evidenceId": evidence_id,
        }
        self.transfers.append((transfer, direction, serial, anchor))

    def certify_pairs(self):
        buckets = defaultdict(list)
        for item in self.transfers:
            edge, direction, serial, _ = item
            if edge["status"] == "single" and edge["timePrecision"] == "second" and re.fullmatch(r"[A-Za-z0-9-]{16,80}", serial) and len(set(serial)) > 3:
                pair_key = tuple(edge[key] for key in ("from", "to", "timeStart", "currency", "amountMinor")) + (serial,)
                buckets[pair_key].append(item)
        hidden = set()
        for items in buckets.values():
            if len(items) != 2 or {item[1] for item in items} != {"收", "付"}:
                continue
            first, second = sorted(items, key=lambda item: item[1] != "付")
            first[0]["status"] = "paired"
            hidden.add(second[0]["id"])
            self.retained[second[3]]["canonicalId"] = first[0]["id"]
        return hidden


def write_rows(file, columns, rows):
    with file.open("x", encoding="utf-8", newline="") as destination:
        writer = csv.DictWriter(destination, fieldnames=columns)
        writer.writeheader()
        writer.writerows(rows)


def build(case_root, output, secret):
    revision = case_root / REVISION
    revised_book = revision / ANALYSIS
    full_book = revision / "全库" / ORIGINAL
    export = Export(output, case_root, secret)
    inputs = {file: digest_file(file) for file in (revised_book, full_book)}
    export.read_sources(revision)
    for bank, loc, row, epoch in workbook_rows(full_book):
        anchor = source_anchor(bank, row)
        if anchor in export.anchors:
            raise ValueError("Repeated physical evidence location in full ledger.")
        evidence_id = stable_id(*anchor)
        original = {
            key: clean(row.get(key)) for key in (
                "本方账号", "对手账号", "对手开户行", "汇总状态", "原金额", "收付方向",
            )
        }
        original["ownKey"] = account_id(row.get("本方账号"), row.get("本方账号文本"))
        export.anchors[anchor] = (evidence_id, original)
        record_key = bank, clean(row["记录编号"])
        export.record_lookups[record_key] = anchor if record_key not in export.record_lookups else None
        if clean(row.get("流水类别")) in {"银行流水", "历史来源待核"}:
            export.add_own(bank, original["ownKey"])
    export.resolve_issuer_aliases(revision)
    export.add_subjects()
    for bank, loc, row, epoch in workbook_rows(revised_book):
        anchor = source_anchor(bank, row)
        if anchor not in export.anchors or anchor in export.retained:
            raise ValueError("Analysis version and full ledger have different physical evidence locations.")
        _, original = export.anchors[anchor]
        export.process(bank, loc, row, epoch, original, original["汇总状态"])
    paired = export.certify_pairs()
    by_anchor = {anchor: export.retained[anchor].get("canonicalId") or export.anchors[anchor][0] for anchor in export.retained}
    resolve = locate_audits(revision, by_anchor)
    write_rows(output / "accounts.csv", ACCOUNT_COLUMNS, export.accounts.values())
    transfers = [edge for edge, _, _, _ in export.transfers if edge["id"] not in paired]
    write_rows(output / "transfers.csv", TRANSFER_COLUMNS, transfers)

    def evidence_rows():
        for bank, loc, row, epoch in workbook_rows(full_book):
            anchor = source_anchor(bank, row)
            evidence_id = export.anchors[anchor][0]
            details = export.retained.get(anchor)
            source = safe_path(row.get("原件路径"))
            date_text, time_text, _, _, _ = transaction_time(transaction_date(row.get("交易日期"), epoch), row.get("交易时间"))
            canonical = by_anchor.get(anchor) or resolve(anchor)
            if not canonical and row.get("重复标记") == "重复" and row.get("保留记录编号"):
                ref = export.record_lookups.get((bank, clean(row["保留记录编号"])))
                canonical = resolve(ref) if ref else None
            if details is None:
                export.counts["nonretained_linked" if canonical else "nonretained_unlinked"] += 1
            result = {
                "id": evidence_id, "recordNo": clean(row["记录编号"]), "bank": bank,
                "sourcePath": source, "sourceSheet": clean(row.get("原工作表")), "sourceRow": clean(row.get("原始行号")),
                "pdfPath": safe_path(row.get("PDF原件路径")), "pdfPage": clean(row.get("PDF页")), "pdfRow": clean(row.get("PDF页内序号")),
                "kind": clean(row.get("流水类别")), "summaryStatus": clean(row.get("汇总状态")), "duplicateFlag": clean(row.get("重复标记")),
                "direction": clean(row.get("收付方向")), "rawAmount": clean(row.get("原金额")),
                "analysisIncluded": "true" if details is not None else "false",
                "quality": "duplicate_or_removed" if details is None and canonical else "no_retained_relation" if details is None else "",
                "ledgerRow": loc, "directionBasis": clean(row.get("方向依据")),
                "sourceHashState": export.source_states.get(ntpath.normcase(source), "unregistered"),
                "date": date_text, "time": time_text, "balance": clean(row.get("交易后余额")),
                "currency": CURRENCIES.get(clean(row.get("币种")).upper(), ""),
                "selectedAmount": clean(row.get("收付口径金额")),
                **(details or {}),
                "canonicalId": canonical or "",
            }
            yield result

    write_rows(output / "evidence.csv", EVIDENCE_COLUMNS, evidence_rows())
    if any(digest_file(file) != digest for file, digest in inputs.items()):
        raise ValueError("An input workbook changed during extraction. Discard the generated files.")
    summary = {
        "inputHashes": {"analysis": inputs[revised_book], "full": inputs[full_book]}, "timezone": "Asia/Shanghai",
        "minorUnits": {"JPY": 0, "default": 2}, "fullRows": len(export.anchors), "analysisRows": len(export.retained),
        "accounts": len(export.accounts), "subjectAccounts": sum(bool(account["subjectKey"]) for account in export.accounts.values()),
        "transferRows": len(transfers), "byStatus": dict(Counter(edge["status"] for edge in transfers)),
        "evidenceBreakdown": dict(export.counts), "byTimePrecision": dict(Counter(edge["timePrecision"] for edge in transfers)),
    }
    with (output / "summary.json").open("x", encoding="utf-8") as destination:
        json.dump(summary, destination, ensure_ascii=False, indent=2)
        destination.write("\n")
    print(json.dumps(summary, ensure_ascii=False))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--case-root", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    options = parser.parse_args()
    case = options.case_root.resolve(strict=True)
    output = options.out.resolve()
    repository = Path(__file__).resolve().parents[2]
    if output.is_relative_to(case) or output.is_relative_to(repository):
        parser.error("Select an independent output folder outside the case and source code directories.")
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        parser.error("Output folder must be empty.")
    build(case, output, secrets.token_bytes(32))


if __name__ == "__main__":
    main()
