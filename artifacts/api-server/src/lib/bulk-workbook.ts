/**
 * The bulk update workbook: Guidelines, Members and Students sheets. Staff download it with the
 * current records, edit it in Excel and upload it again. The column definitions here also drive
 * the guidelines shown on screen.
 */
import ExcelJS from "exceljs";

export type ColumnGuide = {
  key: string;
  header: string;
  /** "new" = required when adding a record; an existing record's value can never be cleared. */
  required: boolean;
  guide: string;
  example: string;
  kind?: "date" | "yesno" | "type" | "parent" | "grade";
};

export const GRADES = ["Kindergarten", "1st", "2nd", "3rd", "4th", "5th", "6th", "7th", "8th", "9th", "10th", "11th", "12th"];
export const CLEAR = "CLEAR";
export const MAX_ROWS = 5000;

export const MEMBER_COLUMNS: ColumnGuide[] = [
  { key: "memberCode", header: "Member ID", required: false, guide: "Leave as it is to update that member. Leave blank to add a new member. Never type your own ID.", example: "MEM-2026-0042" },
  { key: "firstName", header: "First Name", required: true, guide: "Letters, spaces, hyphens and apostrophes.", example: "Anita" },
  { key: "lastName", header: "Last Name", required: true, guide: "Letters, spaces, hyphens and apostrophes.", example: "Sharma" },
  { key: "email", header: "Email", required: true, guide: "A valid email address. Sign-in codes are sent here.", example: "anita@example.com" },
  { key: "phone", header: "Phone", required: true, guide: "10-digit US number, or an India number starting with +91. Each phone can belong to one member only.", example: "614-555-0142" },
  { key: "employer", header: "Employer", required: false, guide: "Company name.", example: "OhioHealth" },
  { key: "tier", header: "Membership Type", required: false, guide: "Choose from the list (Settings → Payments). A permanent type never expires.", example: "Family Membership", kind: "type" },
  { key: "membershipYear", header: "Membership Year", required: false, guide: "Year paid through; the membership ends December 31 of that year. Not needed for permanent types.", example: "2026" },
  { key: "membershipStartDate", header: "Membership Start Date", required: false, guide: "Date the current membership started.", example: "2019-04-14", kind: "date" },
  { key: "addressLine1", header: "Street Address", required: false, guide: "If you enter any part of the address, street, city, state and ZIP are all needed.", example: "123 Maple Dr" },
  { key: "addressLine2", header: "Address Line 2", required: false, guide: "Apartment, suite or unit.", example: "Apt 4" },
  { key: "city", header: "City", required: false, guide: "Part of the address.", example: "Powell" },
  { key: "state", header: "State", required: false, guide: "2-letter code.", example: "OH" },
  { key: "postalCode", header: "ZIP", required: false, guide: "5 digits, or ZIP+4.", example: "43065" },
  { key: "spouseFirstName", header: "Spouse First Name", required: false, guide: "Optional.", example: "Rahul" },
  { key: "spouseLastName", header: "Spouse Last Name", required: false, guide: "Optional.", example: "Sharma" },
  { key: "spouseEmail", header: "Spouse Email", required: false, guide: "Optional.", example: "rahul@example.com" },
  { key: "spousePhone", header: "Spouse Phone", required: false, guide: "Optional.", example: "614-555-0143" },
  { key: "pledgeAmount", header: "Pledge Amount", required: false, guide: "Total agreed for a permanent membership, in dollars.", example: "5000" },
  { key: "bylawsAffirmed", header: "Bylaws Affirmed", required: false, guide: "Yes if the membership form was signed.", example: "Yes", kind: "yesno" },
  { key: "affirmationSignature", header: "Signed By", required: false, guide: "Name signed on the form.", example: "Anita Sharma" },
  { key: "affirmationDate", header: "Signature Date", required: false, guide: "Date on the form.", example: "2026-01-10", kind: "date" },
  { key: "verified", header: "ID Verified", required: false, guide: "Yes marks the member as verified by you. It cannot be changed back here.", example: "Yes", kind: "yesno" },
];

export const STUDENT_COLUMNS: ColumnGuide[] = [
  { key: "studentCode", header: "Student ID", required: false, guide: "Leave as it is to update that student. Leave blank to add a new student.", example: "GK-012" },
  { key: "memberCode", header: "Member ID", required: false, guide: "The parent's Member ID. A new student needs this or the Member Phone. It cannot move a student to another member.", example: "MEM-2026-0042" },
  { key: "memberPhone", header: "Member Phone", required: false, guide: "For a new student whose parent has no Member ID yet: the phone entered for that parent on the Members sheet.", example: "614-555-0142" },
  { key: "firstName", header: "First Name", required: true, guide: "Letters, spaces, hyphens and apostrophes.", example: "Aarav" },
  { key: "lastName", header: "Last Name", required: true, guide: "Letters, spaces, hyphens and apostrophes.", example: "Sharma" },
  { key: "dob", header: "Date of Birth", required: true, guide: "YYYY-MM-DD or MM/DD/YYYY.", example: "2016-05-20", kind: "date" },
  { key: "grade", header: "Grade", required: true, guide: "Choose from the list, Kindergarten to 12th.", example: "4th", kind: "grade" },
  { key: "primaryParent", header: "Primary Parent", required: true, guide: "Whether the member is the Mother or Father. The same for all of a member's children.", example: "Mother", kind: "parent" },
  { key: "motherName", header: "Mother Name", required: false, guide: "For a new student, the primary parent's details are copied from the member when left blank.", example: "Anita Sharma" },
  { key: "motherPhone", header: "Mother Phone", required: false, guide: "A valid phone number.", example: "614-555-0142" },
  { key: "motherEmail", header: "Mother Email", required: false, guide: "A valid email address.", example: "anita@example.com" },
  { key: "motherEmployer", header: "Mother Employer", required: false, guide: "Optional.", example: "OhioHealth" },
  { key: "fatherName", header: "Father Name", required: false, guide: "Optional for the parent who is not the member.", example: "Rahul Sharma" },
  { key: "fatherPhone", header: "Father Phone", required: false, guide: "A valid phone number.", example: "614-555-0143" },
  { key: "fatherEmail", header: "Father Email", required: false, guide: "A valid email address.", example: "rahul@example.com" },
  { key: "fatherEmployer", header: "Father Employer", required: false, guide: "Optional.", example: "IBM" },
  { key: "active", header: "Active", required: false, guide: "Yes or No. New students are active.", example: "Yes", kind: "yesno" },
  { key: "returning", header: "Returning Student", required: false, guide: "Yes if the student attended Gurukul before. A returning student is not charged the new-student Bag & Supplies fee. Blank means a new student.", example: "Yes", kind: "yesno" },
];

export const GENERAL_GUIDELINES = [
  "Columns marked * are required when you add a new member or student.",
  "To update a record, keep its ID and change only the cells you need. Cells left blank keep their current value.",
  `To erase an optional value, type ${CLEAR} in the cell. Required values cannot be erased.`,
  "To add a record, use an empty row and leave the ID blank.",
  "Removing a row from the file does not delete anything. Use Delete on the Members page instead.",
  "Adding a student here creates the profile only. Register them for courses afterwards with Register Student.",
  "Do not rename the sheets or the column headings.",
  "Nothing is saved until you have reviewed the changes and pressed Apply.",
];

export type SheetName = "Members" | "Students";
/** One row as text; undefined = blank (keep), null = CLEAR. */
export type RawRow = { row: number; cells: Record<string, string | null | undefined> };
export type ParsedWorkbook = { members: RawRow[]; students: RawRow[]; notes: string[] };

export class WorkbookError extends Error {}

const normalizeHeader = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Text of a cell, whatever Excel stored: text, number, date, link, rich text or formula result. */
export function cellText(value: unknown, isDate = false): string {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : "";
  if (typeof value === "object") {
    const cell = value as { text?: unknown; richText?: { text: string }[]; result?: unknown; error?: string };
    if (cell.richText) return cellText(cell.richText.map(part => part.text).join(""), isDate);
    if (cell.text !== undefined) return cellText(cell.text, isDate);
    if (cell.result !== undefined) return cellText(cell.result, isDate);
    return cell.error ?? "";
  }
  const text = String(value).trim();
  if (!isDate) return text;
  // A date pasted into a text cell can arrive as Excel's serial day number (days since 1899-12-30).
  if (/^\d{4,5}(\.\d+)?$/.test(text)) return new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(text)) * 86_400_000).toISOString().slice(0, 10);
  const us = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  return us ? `${us[3]}-${us[1].padStart(2, "0")}-${us[2].padStart(2, "0")}` : text;
}

export async function readWorkbook(file: Buffer): Promise<ParsedWorkbook> {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(file as unknown as ArrayBuffer);
  } catch {
    throw new WorkbookError("This is not an Excel (.xlsx) file. Download the file from step 1, edit it in Excel and save it as .xlsx.");
  }
  const notes: string[] = [];
  const read = (name: SheetName, columns: ColumnGuide[], idKey: string): RawRow[] => {
    const sheet = workbook.worksheets.find(candidate => normalizeHeader(candidate.name) === normalizeHeader(name));
    if (!sheet) return [];
    const byColumn = new Map<number, ColumnGuide>();
    sheet.getRow(1).eachCell((cell, index) => {
      const header = cellText(cell.value);
      const column = columns.find(candidate => normalizeHeader(candidate.header) === normalizeHeader(header));
      if (!column) { if (header) notes.push(`${name}: the column "${header}" is not recognized and was ignored.`); return; }
      if ([...byColumn.values()].includes(column)) throw new WorkbookError(`${name}: the column "${column.header}" appears twice.`);
      byColumn.set(index, column);
    });
    if (!byColumn.size && !sheet.actualRowCount) return [];
    if (![...byColumn.values()].some(column => column.key === idKey)) {
      throw new WorkbookError(`${name}: the "${columns.find(column => column.key === idKey)!.header}" column is missing. Keep the headings from the downloaded file.`);
    }
    const rows: RawRow[] = [];
    sheet.eachRow((row, number) => {
      if (number === 1) return;
      const cells: RawRow["cells"] = {};
      let filled = false;
      for (const [index, column] of byColumn) {
        const text = cellText(row.getCell(index).value, column.kind === "date");
        if (!text) continue;
        filled = true;
        cells[column.key] = text.toUpperCase() === CLEAR ? null : text;
      }
      if (filled) rows.push({ row: number, cells });
    });
    if (rows.length > MAX_ROWS) throw new WorkbookError(`${name}: at most ${MAX_ROWS} rows can be updated at once.`);
    return rows;
  };
  const members = read("Members", MEMBER_COLUMNS, "memberCode");
  const students = read("Students", STUDENT_COLUMNS, "studentCode");
  if (!members.length && !students.length) {
    throw new WorkbookError("No rows were found. The file needs a Members or Students sheet with the headings from the downloaded file.");
  }
  return { members, students, notes };
}

export async function writeWorkbook(
  data: { members: Record<string, string>[]; students: Record<string, string>[]; tierNames: string[] },
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const guide = workbook.addWorksheet("Guidelines");
  guide.columns = [{ width: 24 }, { width: 14 }, { width: 80 }, { width: 24 }];
  guide.addRow(["Bulk update guidelines"]).font = { bold: true, size: 14 };
  for (const line of GENERAL_GUIDELINES) {
    const row = guide.addRow([`• ${line}`]);
    guide.mergeCells(row.number, 1, row.number, 4);
    row.getCell(1).alignment = { wrapText: true, vertical: "top" };
  }
  for (const [title, columns] of [["Members sheet", MEMBER_COLUMNS], ["Students sheet", STUDENT_COLUMNS]] as const) {
    guide.addRow([]);
    guide.addRow([title]).font = { bold: true, size: 12 };
    guide.addRow(["Column", "Required", "What to enter", "Example"]).font = { bold: true };
    for (const column of columns) {
      const row = guide.addRow([column.header, column.required ? "Required" : "Optional", column.guide, column.example]);
      row.getCell(3).alignment = { wrapText: true, vertical: "top" };
      if (column.required) row.getCell(2).font = { bold: true, color: { argb: "FFB91C1C" } };
    }
  }

  const lists = workbook.addWorksheet("Lists", { state: "hidden" });
  const options: Record<string, string[]> = { type: data.tierNames, yesno: ["Yes", "No"], parent: ["Mother", "Father"], grade: GRADES };
  const ranges: Record<string, string> = {};
  Object.entries(options).forEach(([kind, values], index) => {
    values.forEach((value, row) => { lists.getCell(row + 1, index + 1).value = value; });
    const letter = String.fromCharCode(65 + index);
    ranges[kind] = `Lists!$${letter}$1:$${letter}$${Math.max(1, values.length)}`;
  });

  const addSheet = (name: SheetName, columns: ColumnGuide[], rows: Record<string, string>[]) => {
    const sheet = workbook.addWorksheet(name, { views: [{ state: "frozen", xSplit: 1, ySplit: 1 }] });
    sheet.columns = columns.map(column => ({ width: Math.max(14, column.header.length + 4), style: { numFmt: "@" } })); // text keeps ZIPs and dates as typed
    const header = sheet.addRow(columns.map(column => column.required ? `${column.header} *` : column.header));
    header.eachCell((cell, index) => {
      cell.font = { bold: true, color: { argb: "FFFFFFFF" } };
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: columns[index - 1].required ? "FFB91C1C" : "FF475569" } };
      cell.note = columns[index - 1].guide;
    });
    for (const row of rows) sheet.addRow(columns.map(column => row[column.key] ?? ""));
    const lastRow = rows.length + 201; // lists also work on the empty rows used for additions
    columns.forEach((column, index) => {
      const range = column.kind && ranges[column.kind];
      if (!range) return;
      for (let row = 2; row <= lastRow; row++) {
        sheet.getCell(row, index + 1).dataValidation = {
          type: "list", allowBlank: true, formulae: [range],
          showErrorMessage: true, errorStyle: "warning", errorTitle: column.header, error: "Choose a value from the list.",
        };
      }
    });
  };
  addSheet("Members", MEMBER_COLUMNS, data.members);
  addSheet("Students", STUDENT_COLUMNS, data.students);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}
