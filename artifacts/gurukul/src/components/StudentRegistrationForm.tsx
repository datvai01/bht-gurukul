import { templeToday } from "@/lib/temple-date";
import { useState, useEffect, useCallback, useRef } from "react";
import { adminApi, type CurrentRegistrationSummary, type RegistrationBalance } from "@/lib/adminApi";
import { membershipEndYear, membershipExpiryLabel, membershipStatus, PERMANENT_MEMBERSHIP_YEAR, templeYear } from "@/lib/membership";
import { type PrimaryMemberRole } from "@/lib/primary-member";
import { POLICIES_URL } from "@/lib/policies";
import { TimingConflictNotice } from "@/components/registration/TimingConflictNotice";
import {
  AddressFields, EMPTY_ADDRESS, formatAddressParts, isCompleteAddress, parseAddress, validateAddressParts,
  type AddressErrors, type AddressParts,
} from "@/components/registration/AddressFields";
import {
  validateEmail as _validateEmail,
  validatePersonName as _validatePersonName,
  validateAddress as _validateAddress,
  validateMemberPhone as _validateMemberPhone,
  formatMemberPhone,
} from "@/lib/validators";
import {
  Loader2, Plus, Trash2, BookOpen, GraduationCap, Users,
  Search, UserCheck, UserPlus, ChevronRight, ShieldCheck,
  AlertCircle, BadgeDollarSign, RefreshCw, Receipt, CheckCircle2, Clock,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "sonner";
import { apiFetch, errorMessage, failureFrom, showError, showLoadError } from "@/lib/errors";

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_AGE = 22;
// Students must be at least 6 on the administrator-configured Session Start Date.
const MIN_AGE = 6;

function dateYearsBefore(reference: string, years: number): string {
  const [year, month, day] = reference.split("-").map(Number);
  const lastDayOfMonth = new Date(Date.UTC(year - years, month, 0)).getUTCDate();
  const date = new Date(Date.UTC(year - years, month - 1, Math.min(day, lastDayOfMonth)));
  return date.toISOString().slice(0, 10);
}

function ageOnDate(value: string, reference: string): number | null {
  if (!value) return null;
  const [year, month, day] = value.split("-").map(Number);
  const birthDate = new Date(year, month - 1, day);
  if (
    Number.isNaN(birthDate.getTime()) ||
    birthDate.getFullYear() !== year ||
    birthDate.getMonth() !== month - 1 ||
    birthDate.getDate() !== day
  ) return null;
  const [refYear, refMonth, refDay] = reference.split("-").map(Number);
  let age = refYear - year;
  if (
    refMonth < month ||
    (refMonth === month && refDay < day)
  ) age--;
  return age;
}

function formatIsoDate(value: string): string {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return match
    ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
      .toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })
    : value;
}

const GRADES = [
  "Kindergarten","1st","2nd","3rd","4th","5th","6th",
  "7th","8th","9th","10th","11th","12th",
];

export const EMPLOYERS_LIST = [
  "Accenture",
  "Amazon",
  "American Electric Power (AEP)",
  "Bath & Body Works",
  "Cardinal Health",
  "Chipotle Mexican Grill",
  "Honda of America Manufacturing",
  "Huntington National Bank",
  "IBM",
  "JPMorgan Chase",
  "Microsoft",
  "Nationwide Children's Hospital",
  "Nationwide Insurance",
  "OhioHealth",
  "Ohio State University",
  "Oracle",
  "PricewaterhouseCoopers (PwC)",
  "Safelite AutoGlass",
  "State of Ohio",
  "Tata Consultancy Services",
  "Tech Mahindra",
  "Victoria's Secret & Co.",
  "Walmart",
  "Wipro",
  "Worthington Industries",
  "Prefer Not to Disclose",
  "Other (please specify)",
];

// ─── Validation helpers ───────────────────────────────────────────────────────

function validatePhone(v: string): string { return _validateMemberPhone(v, true); }
function validateEmail(v: string): string { return _validateEmail(v, true); }
function validatePersonName(v: string, label: string): string { return _validatePersonName(v, label); }

// Age is measured on the Session Start Date, not the day the form is filled in.
function validateDob(v: string, minimumAge: number, sessionStart: string): string {
  if (!v) return "Date of birth is required.";
  if (v >= templeToday()) return "Date of birth must be in the past.";
  const ageYears = ageOnDate(v, sessionStart);
  if (ageYears === null) return "Please enter a valid date.";
  if (ageYears < minimumAge) {
    return minimumAge === MIN_AGE
      ? `Student must be at least ${MIN_AGE} years old on the session start date (${formatIsoDate(sessionStart)}).`
      : `Student must be at least ${minimumAge} years old on the session start date for the selected course(s).`;
  }
  if (ageYears > MAX_AGE) return `Please check the date of birth — the student appears to be over ${MAX_AGE} years old.`;
  return "";
}

function validateAddress(v: string): string { return _validateAddress(v); }

function validateLookupInput(v: string): string {
  return _validateMemberPhone(v, true);
}

function isMemberNotFoundError(error: unknown): boolean {
  return errorCode(error) === "member-not-found";
}

function errorStatus(error: unknown): number | undefined {
  return error instanceof Error ? (error as Error & { status?: number }).status : undefined;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as Error & { code?: string }).code : undefined;
}

// The verified registration session (60 minutes) has expired or was lost.
function isAccessExpired(error: unknown): boolean {
  return errorStatus(error) === 401 || errorCode(error) === "verify-again";
}

function formatRegistrationDate(value: string): string {
  const dateOnly = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const date = dateOnly
    ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
    : new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString();
}

function isActiveEnrollmentStatus(status: string): boolean {
  const normalized = status.trim().toLocaleLowerCase();
  return normalized === "enrolled" || normalized === "active";
}

function focusFirstFieldError() {
  requestAnimationFrame(() => {
    const first = document.querySelector<HTMLElement>('[data-field-error="true"]');
    first?.scrollIntoView({ behavior: "smooth", block: "center" });
    first?.focus({ preventScroll: true });
  });
}

// ─── Types ────────────────────────────────────────────────────────────────────

type MetaSection  = { id: number; sectionName: string };
// full: every place in the level is taken for the registration year.
type MetaLevel    = { id: number; levelNumber: number; className: string; full?: boolean; sections: MetaSection[] };
// schedule: the subject's class timing, set by the administrator and shared by all levels.
export type MetaCourse = { id: number; name: string; icon: string; fee?: number | null; schedule?: string; ageGroup?: string | null; levels: MetaLevel[] };

function courseTiming(course: MetaCourse | undefined | null): string {
  return course?.schedule?.trim() || "Timing to be announced";
}
type Meta         = { courses: MetaCourse[] };

function minimumAgeForCourse(course: MetaCourse | undefined): number {
  const match = course?.ageGroup?.match(/\b(\d+)\s*(?:\+|(?:-|–|to)\s*\d+)/i);
  return Math.max(MIN_AGE, match ? Number(match[1]) : MIN_AGE);
}

type FoundMember  = {
  id: number;
  memberCode: string | null;
  memberContextToken: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  employer: string | null;
  address: string | null;
  membershipYear: number | null;
  createdAt: string;
  validationStatus?: string | null;
  membershipFee?: number | null; // annual fee of this member's membership type
  memFeeStatus: string | null;
  memFeePaid: number;
  memFeeDue: number;
};

type LinkedStudent = {
  id: number;
  studentCode: string;
  name: string;
  primaryMemberRole?: string | null;
  dob: string | null;
  grade: string | null;
  curriculumYear: string | null;
  motherName: string | null;
  motherPhone: string | null;
  motherEmail: string | null;
  motherEmployer: string | null;
  fatherName: string | null;
  fatherPhone: string | null;
  fatherEmail: string | null;
  fatherEmployer: string | null;
  address: string | null;
  volunteerParent: boolean | null;
  volunteerArea: string | null;
};

// Parents choose a course and level only; section (time slot) assignment is done by administrators.
// Course fees always come from Course Management, for parents and administrators alike.
type EnrollmentDraft = {
  key:       number;
  courseId:  number | "";
  levelId:   number | "";
};

type ExistingSubjectDraft = { courseLevelId: number | ""; sectionId: number | null };

type Errors = Record<string, string>;

// ─── Sub-components ───────────────────────────────────────────────────────────

function FieldError({ msg }: { msg?: string }) {
  if (!msg) return null;
  return (
    <p className="text-xs text-red-600 mt-1 flex items-center gap-1" role="alert">
      <AlertCircle className="w-3 h-3 shrink-0" /> {msg}
    </p>
  );
}

function Field({
  label, required, error, hint, children,
}: {
  label: string; required?: boolean; error?: string; hint?: string; children: React.ReactNode;
}) {
  return (
    <div>
      <label className="text-xs font-semibold text-secondary mb-1 block">
        {label}{required && <span className="text-red-500 ml-0.5">*</span>}
        {hint && <span className="ml-1.5 font-normal text-muted-foreground">({hint})</span>}
      </label>
      {children}
      <FieldError msg={error} />
    </div>
  );
}

function SectionLabel({ icon, title }: { icon: React.ReactNode; title: string }) {
  return (
    <div className="flex items-center gap-2 py-2 border-b border-border mb-4">
      <span className="text-primary">{icon}</span>
      <span className="text-sm font-bold text-secondary uppercase tracking-wide">{title}</span>
    </div>
  );
}

function CurrentRegistrationCard({
  summary, selectedAction, onSelectAction, onChangeSelection, readOnly = false,
}: {
  summary: CurrentRegistrationSummary;
  selectedAction: "change" | "add" | "keep" | null;
  onSelectAction: (action: "change" | "add" | "keep") => void;
  onChangeSelection: () => void;
  readOnly?: boolean;
}) {
  const registeredDate = formatRegistrationDate(summary.registeredAt);
  return (
    <div className="p-4 rounded-xl bg-white border border-blue-200 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-sm font-bold text-secondary">{summary.studentName}'s current registration</p>
          <p className="text-xs text-muted-foreground">
            {summary.dateSource === "first_enrollment" ? "First recorded enrollment date" : "Registration date"}: {registeredDate}{summary.curriculumYear ? ` · ${summary.curriculumYear}` : ""}
          </p>
        </div>
        <button type="button" onClick={onChangeSelection} className="text-xs font-medium text-blue-700 hover:underline">
          Choose another student
        </button>
      </div>
      {readOnly && (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status">
          {summary.studentName} is already registered for the {summary.curriculumYear ?? "current"} curriculum year, so no new
          registration can be created. The subjects below are read-only. Any subject changes must be requested through the
          Gurukul Administration.
        </p>
      )}
      <div className="space-y-2">
        <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Current subjects</p>
        {summary.subjects.length === 0 ? (
          <p className="text-sm text-muted-foreground">No subjects are listed.</p>
        ) : summary.subjects.map(subject => (
          <div key={subject.enrollmentId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-slate-50 px-3 py-2 text-sm">
            <span className="font-medium text-secondary">
              {subject.courseName} · {subject.className}{subject.sectionName ? ` · ${subject.sectionName}` : ""}
            </span>
            <span className="text-xs text-muted-foreground">{subject.status}</span>
          </div>
        ))}
      </div>
      {!readOnly && <fieldset className="space-y-2">
        <legend className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">What would you like to do?</legend>
        {([
          ["change", "Change Existing Registration", "(add or remove subjects)"],
          ["add", "Add More Subjects", "(append courses not already active)"],
          ["keep", "Keep Current Registration", "(read-only summary)"],
        ] as const).map(([action, label, detail]) => (
          <label key={action} className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm ${
            selectedAction === action ? "border-primary bg-primary/5" : "border-border hover:border-primary/40"
          }`}>
            <input
              type="radio"
              name={`existing-registration-${summary.id}`}
              value={action}
              checked={selectedAction === action}
              onChange={() => onSelectAction(action)}
              className="mt-0.5 accent-primary"
            />
            <span><strong className="text-secondary">{label}</strong><span className="ml-1 text-xs text-muted-foreground">{detail}</span></span>
          </label>
        ))}
      </fieldset>}
    </div>
  );
}

function EmployerSelect({
  value, otherValue, onChange, onOtherChange, onBlur, error, cls,
}: {
  value: string; otherValue: string;
  onChange: (v: string) => void; onOtherChange: (v: string) => void;
  onBlur?: () => void; error?: string; cls: string;
}) {
  return (
    <div className="space-y-2">
      <select
        required
        value={value}
        onChange={e => onChange(e.target.value)}
        onBlur={onBlur}
        className={cls}
      >
        <option value="">— Select employer —</option>
        {EMPLOYERS_LIST.map(emp => <option key={emp} value={emp}>{emp}</option>)}
      </select>
      {value === "Other (please specify)" && (
        <input
          required
          value={otherValue}
          onChange={e => onOtherChange(e.target.value)}
          placeholder="Please type your employer's name"
          className={cls}
        />
      )}
      <FieldError msg={error} />
    </div>
  );
}

// ─── Main Form Component ──────────────────────────────────────────────────────

export type RegistrationPaymentInfo = {
  memberId?:   number;                      // resolved member id for the payment step
  isNewMember: boolean;                     // true if this was a brand-new temple member
  balance:     RegistrationBalance | null;  // server-computed outstanding fees
  confirmationEmail: string | null;         // where the confirmation email is sent
};

type Props = {
  onSuccess: (studentCode: string, studentName: string, paymentInfo: RegistrationPaymentInfo) => void;
  onBack?:   () => void;
  submitLabel?: string;
  adminMode?: boolean;
  /** Staff only: look up this member and select this student when the form opens. */
  startWith?: { memberPhone: string; studentCode: string };
};

export function StudentRegistrationForm({ onSuccess, onBack, submitLabel = "Register Student", adminMode = false, startWith }: Props) {
  // ── Course meta ──
  const [meta, setMeta]       = useState<Meta | null>(null);
  const [loading, setLoading] = useState(true);

  // ── Phase control ──
  // member-check → form (student details → course selection). "already-registered" shows a
  // current-year registration read-only. "existing-editor"/"existing-done" are admin-only
  // subject changes; parents cannot change subjects after submission.
  const [phase, setPhase] = useState<"member-check" | "form" | "existing-editor" | "existing-done" | "already-registered">("member-check");

  // ── Phase 1: Member check ──
  const [isExistingMember, setIsExistingMember] = useState<boolean | null>(null);
  const [publicStep, setPublicStep] = useState<"choice" | "hint" | "otp" | "verified">("choice");
  const [phoneVerified, setPhoneVerified] = useState("");
  const [maskedEmail, setMaskedEmail] = useState("");
  const [contactEmail, setContactEmail] = useState("");
  const [existingIdentifier, setExistingIdentifier] = useState("");
  const [needsExistingIdentifier, setNeedsExistingIdentifier] = useState(false);
  const [phoneVerificationError, setPhoneVerificationError] = useState("");
  const [memberChoiceError, setMemberChoiceError] = useState("");
  const [lookupValue,      setLookupValue]      = useState("");
  const [lookupLoading,    setLookupLoading]    = useState(false);
  const [foundMember,      setFoundMember]      = useState<FoundMember | null>(null);
  const [lookupError,      setLookupError]      = useState("");
  const [linkedStudents,   setLinkedStudents]   = useState<LinkedStudent[]>([]);
  const [linkedLoading,    setLinkedLoading]    = useState(false);
  const [prefillSource,    setPrefillSource]    = useState<LinkedStudent | null>(null);
  const [accessStage, setAccessStage] = useState<"idle" | "verified">("idle");
  const [accessCode, setAccessCode] = useState("");
  const [accessLoading, setAccessLoading] = useState(false);
  const [accessError, setAccessError] = useState("");
  const [selectedExistingStudent, setSelectedExistingStudent] = useState<LinkedStudent | null>(null);
  const [currentRegistration, setCurrentRegistration] = useState<CurrentRegistrationSummary | null>(null);
  const [registrationLoading, setRegistrationLoading] = useState(false);
  const [registrationError, setRegistrationError] = useState("");
  const [existingAction, setExistingAction] = useState<"change" | "add" | "keep" | null>(null);
  const [editorSubjects, setEditorSubjects] = useState<ExistingSubjectDraft[]>([]);
  const [editorSaving, setEditorSaving] = useState(false);
  const [editorError, setEditorError] = useState("");
  // Student step: details are validated (age + duplicate checks) before course selection opens.
  const [detailsConfirmed, setDetailsConfirmed] = useState(false);
  const [checkingDetails, setCheckingDetails] = useState(false);
  // The same name and date of birth is on file under another member. Only staff may confirm it is a different student.
  const [possibleDuplicate, setPossibleDuplicate] = useState("");
  const [differentStudent, setDifferentStudent] = useState("");
  const [matchedStudentCode, setMatchedStudentCode] = useState<string | null>(null);
  const [matchedStudentNotice, setMatchedStudentNotice] = useState("");
  const [alreadyRegistered, setAlreadyRegistered] = useState<CurrentRegistrationSummary | null>(null);
  const [advanceRenewal, setAdvanceRenewal] = useState(false);
  const lookupSequence = useRef(0);
  const registrationSequence = useRef(0);
  const studentPrefilled = useRef(false); // the student fields hold a selected child's saved details

  const [addressParts, setAddressParts] = useState<AddressParts>({ ...EMPTY_ADDRESS });
  const [addressPartsErrors, setAddressPartsErrors] = useState<AddressErrors>({});
  const [addressConfirmed, setAddressConfirmed] = useState(false);
  const [editingAddress, setEditingAddress] = useState(false);
  const [addressSaving, setAddressSaving] = useState(false);
  const [addressSaveError, setAddressSaveError] = useState("");

  // New member fields (if not existing)
  const [memberFirstName, setMemberFirstName] = useState("");
  const [memberLastName,  setMemberLastName]  = useState("");
  const [memberEmail, setMemberEmail] = useState("");
  const [memberPhone, setMemberPhone] = useState("");
  const [memberEmployer, setMemberEmployer] = useState("");
  const [memberEmployerOther, setMemberEmployerOther] = useState("");
  const [p1Errors,    setP1Errors]    = useState<Errors>({});
  const [contactEmailError, setContactEmailError] = useState("");
  const [advancingMember, setAdvancingMember] = useState(false);
  const advanceInFlight = useRef(false);

  // Inline member renewal (during registration for expired members)
  const [renewingMember, setRenewingMember] = useState(false);
  const [renewalAlreadyApplied, setRenewalAlreadyApplied] = useState(false);

  async function handleRenewMember() {
    if (!foundMember) return;
    setRenewingMember(true);
    try {
      const renewed = await adminApi.members.renew(foundMember.id) as { createdAt: string; membershipYear?: number | null };
      setFoundMember({ ...foundMember, createdAt: renewed.createdAt, membershipYear: renewed.membershipYear ?? foundMember.membershipYear });
      setRenewalAlreadyApplied(true);
      setMembershipConfirmed(true);
      setMembershipRenewalOpted(true);
      setMembershipError("");
      toast.success("Membership renewed — you may now continue.");
    } catch (err) {
      if (isAccessExpired(err) && handleAccessExpired()) return;
      showError(err, "The membership could not be renewed.");
    } finally {
      setRenewingMember(false);
    }
  }

  // Membership renewal acknowledgment
  const [membershipConfirmed, setMembershipConfirmed] = useState(false);
  const [membershipError,     setMembershipError]     = useState("");
  // Whether this registration should include membership renewal fee
  const [membershipRenewalOpted, setMembershipRenewalOpted] = useState(false);

  // Resolved member id (set after lookup or creation)
  const [resolvedMemberId, setResolvedMemberId] = useState<number | null>(null);
  const [memberContextToken, setMemberContextToken] = useState<string | null>(null);
  const [primaryMemberRole, setPrimaryMemberRole] = useState<PrimaryMemberRole | null>(null);

  // ── Phase 2: Student fields ──
  const [saving,  setSaving]  = useState(false);
  const [errors,  setErrors]  = useState<Errors>({});

  const [firstName,   setFirstName]   = useState("");
  const [lastName,    setLastName]    = useState("");
  const [dob,         setDob]         = useState("");
  const [grade,       setGrade]       = useState("");
  const [curricYear,  setCurricYear]  = useState("");

  // ── Registration window (loaded from /api/settings) ──────────────────────────
  const [registrationOpen, setRegistrationOpen] = useState<boolean | null>(null);
  const [registrationSettingsError, setRegistrationSettingsError] = useState("");
  const [sessionStartDate, setSessionStartDate] = useState("");

  const [motherName,          setMotherName]          = useState("");
  const [motherPhone,         setMotherPhone]         = useState("");
  const [motherEmail,         setMotherEmail]         = useState("");
  const [motherEmployer,      setMotherEmployer]      = useState("");
  const [motherEmployerOther, setMotherEmployerOther] = useState("");

  const [fatherName,          setFatherName]          = useState("");
  const [fatherPhone,         setFatherPhone]         = useState("");
  const [fatherEmail,         setFatherEmail]         = useState("");
  const [fatherEmployer,      setFatherEmployer]      = useState("");
  const [fatherEmployerOther, setFatherEmployerOther] = useState("");

  const [address, setAddress] = useState("");

  const [volunteerParent, setVolunteerParent] = useState(false);
  const [volunteerArea,   setVolunteerArea]   = useState("");


  const [policyAgreed, setPolicyAgreed] = useState(false);

  // ── Fee settings (loaded from portal settings) ──
  // Fees come only from administrator configuration; null means not configured.
  const [newMemberFee, setMembershipFee] = useState<number | null>(null);
  // An existing member pays the fee of their own membership type.
  const membershipFee = isExistingMember === true && foundMember?.membershipFee != null ? foundMember.membershipFee : newMemberFee;
  // One-time Bag & Supplies fee for new students (administrator setting; $11.00 by default).
  const [bagSuppliesFee, setBagSuppliesFee] = useState<number | null>(11);
  // Whether the student is registering with BHT Gurukul for the first time (set by the duplicate check).
  const [studentIsNew, setStudentIsNew] = useState(true);
  const [registrationOpenDate,  setRegistrationOpenDate]  = useState("");
  const [registrationCloseDate, setRegistrationCloseDate] = useState("");

  const [enrollments, setEnrollments] = useState<EnrollmentDraft[]>([
    { key: 0, courseId: "", levelId: "" },
  ]);
  const [draftKey, setDraftKey] = useState(1);
  // Admin registrations fall back to today if the Session Start Date is not configured.
  const ageReferenceDate = sessionStartDate || templeToday();
  const courseMinimumAge = Math.max(
    MIN_AGE,
    ...enrollments
      .filter(enrollment => enrollment.courseId)
      .map(enrollment => minimumAgeForCourse(meta?.courses.find(course => course.id === enrollment.courseId))),
  );
  const dateMax = dateYearsBefore(ageReferenceDate, courseMinimumAge);
  const dateMin = dateYearsBefore(ageReferenceDate, MAX_AGE);

  useEffect(() => {
    adminApi.students.meta()
      .then((d) => {
        const loaded = d as Meta;
        setMeta(loaded);
        // "Enroll in Hindi" on the Courses page opens /register?course=<id> with that course chosen.
        const wanted = adminMode ? 0 : Number(new URLSearchParams(window.location.search).get("course"));
        const course = loaded.courses.find(item => item.id === wanted && item.fee != null);
        if (course) setEnrollments(prev => prev.length === 1 && !prev[0].courseId ? [{ ...prev[0], courseId: course.id }] : prev);
      })
      .catch(err => showLoadError(err, "The list of courses could not be loaded."))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    apiFetch("/api/settings")
      .then(async r => {
        if (!r.ok) throw await failureFrom(r);
        return r.json();
      })
      .then((s: Record<string, string>) => {
        const toFee = (value: string | undefined) =>
          value?.trim() && Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : null;
        const mf = toFee(s.stripe_membership_fee);
        setMembershipFee(mf);
        setBagSuppliesFee(s.bag_supplies_fee === undefined ? 11 : toFee(s.bag_supplies_fee));
        // ── Registration window ──
        const rcy = s.registration_curriculum_year?.trim() || "";
        const rod = s.registration_open_date  || "";
        const rcd = s.registration_close_date || "";
        setRegistrationOpenDate(rod);
        setRegistrationCloseDate(rcd);
        if (!rcy) {
          setRegistrationSettingsError(adminMode ? "The registration school year has not been set. Set it in Settings." : "Registration is not ready yet because the school year has not been set. Please contact the administration.");
          setRegistrationOpen(false);
          return;
        }
        // Always default to the active curriculum year from settings
        setCurricYear(rcy);
        const ssd = s.session_start_date?.trim() || "";
        setSessionStartDate(/^\d{4}-\d{2}-\d{2}$/.test(ssd) ? ssd : "");
        if (!/^\d{4}-\d{2}-\d{2}$/.test(ssd) && !adminMode) {
          setRegistrationSettingsError("Registration is not ready yet because the first day of classes has not been set. Please contact the administration.");
          setRegistrationOpen(false);
          return;
        }
        // Compute whether window is open
        if (rod && rcd) {
          const today = templeToday();
          setRegistrationOpen(today >= rod && today <= rcd);
        } else {
          setRegistrationOpen(false); // no window configured → closed
        }
      })
      .catch(err => {
        setRegistrationSettingsError(errorMessage(err, "The registration page could not be loaded."));
        setRegistrationOpen(false);
      });
  }, []); // adminMode is a stable prop — safe with empty deps

  // Active existing members need no acknowledgment; new members must explicitly agree.
  // membershipRenewalOpted means this registration includes the current year's membership fee
  // (new members, or expired members who renewed); advanceRenewal adds next year's fee.
  useEffect(() => {
    if (isExistingMember === false) {
      setMembershipRenewalOpted(true); // new members always pay membership fee
      return;
    }
    if (isExistingMember === true && foundMember &&
        membershipStatus(foundMember.createdAt, undefined, foundMember.membershipYear).isActive) {
      setMembershipConfirmed(true);
    }
  }, [foundMember, isExistingMember]);

  // ── Computed employer values (resolve "Other" to custom text) ──
  const effectiveMemberEmployer = memberEmployer === "Other (please specify)"
    ? memberEmployerOther.trim() : memberEmployer;
  const enteredMotherEmployer = motherEmployer === "Other (please specify)"
    ? motherEmployerOther.trim() : motherEmployer;
  const enteredFatherEmployer = fatherEmployer === "Other (please specify)"
    ? fatherEmployerOther.trim() : fatherEmployer;
  // A new member is not saved until the registration is submitted; its details come from page 1.
  const newMemberDraft = isExistingMember === false && addressConfirmed ? {
    id: null as number | null,
    memberCode: null as string | null,
    name: `${memberFirstName.trim()} ${memberLastName.trim()}`.trim(),
    phone: (adminMode ? memberPhone : phoneVerified).replace(/\D/g, ""),
    email: memberEmail.trim(),
    employer: effectiveMemberEmployer,
  } : null;
  const primaryMember = isExistingMember ? foundMember : newMemberDraft;
  // Parent details are the form fields. The Primary Member's fields are pre-filled from the
  // verified member record (applyPrimaryMember) and remain editable for this registration.
  const registrationMother = { name: motherName, phone: motherPhone, email: motherEmail, employer: enteredMotherEmployer };
  const registrationFather = { name: fatherName, phone: fatherPhone, email: fatherEmail, employer: enteredFatherEmployer };
  const effectiveMotherEmployer = registrationMother.employer;
  const effectiveFatherEmployer = registrationFather.employer;

  const parentSetters = {
    mother: { name: setMotherName, phone: setMotherPhone, email: setMotherEmail, employer: setMotherEmployer, employerOther: setMotherEmployerOther },
    father: { name: setFatherName, phone: setFatherPhone, email: setFatherEmail, employer: setFatherEmployer, employerOther: setFatherEmployerOther },
  } as const;

  // Pre-fill the chosen Primary Member from the member record. Only empty fields are filled, so a
  // returning student's saved details or the parent's own edits are kept. When the parent switches
  // roles, values copied from the member record are removed from the parent no longer selected.
  function applyPrimaryMember(role: PrimaryMemberRole, previous: PrimaryMemberRole | null) {
    if (!primaryMember) return;
    const memberValues = {
      name: primaryMember.name?.trim() ?? "",
      phone: formatMemberPhone(primaryMember.phone ?? ""),
      email: primaryMember.email?.trim() ?? "",
    };
    const current = { mother: registrationMother, father: registrationFather };
    if (previous && previous !== role) {
      const same = (field: "name" | "phone" | "email", a: string, b: string) => field === "phone"
        ? a.replace(/\D/g, "") === b.replace(/\D/g, "")
        : a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();
      for (const field of ["name", "phone", "email"] as const) {
        if (memberValues[field] && same(field, current[previous][field], memberValues[field])) {
          parentSetters[previous][field]("");
        }
      }
      const memberEmployer = primaryMember.employer?.trim();
      if (memberEmployer && current[previous].employer === memberEmployer) {
        parentSetters[previous].employer("");
        parentSetters[previous].employerOther("");
      }
      // Messages about the previous parent's fields no longer apply.
      setErrors(prev => Object.fromEntries(Object.entries(prev).filter(([field]) => !field.startsWith(previous))));
    }
    for (const field of ["name", "phone", "email"] as const) {
      if (memberValues[field] && !current[role][field].trim()) parentSetters[role][field](memberValues[field]);
    }
    const employer = primaryMember.employer?.trim();
    if (employer && !current[role].employer) {
      if (EMPLOYERS_LIST.includes(employer)) {
        parentSetters[role].employer(employer);
        parentSetters[role].employerOther("");
      } else {
        parentSetters[role].employer("Other (please specify)");
        parentSetters[role].employerOther(employer);
      }
    }
  }

  // ── Enrollment helpers ──
  function addEnrollment() {
    setEnrollments(prev => [...prev, { key: draftKey, courseId: "", levelId: "" }]);
    setDraftKey(k => k + 1);
  }
  function removeEnrollment(key: number) {
    setEnrollments(prev => prev.filter(e => e.key !== key));
  }
  function updateEnrollment(key: number, patch: Partial<EnrollmentDraft>) {
    if (patch.courseId !== undefined) {
      setErrors(prev => ({ ...prev, [`course-${key}`]: "", [`level-${key}`]: "", dob: "" }));
    } else if (patch.levelId !== undefined) {
      setErrors(prev => ({ ...prev, [`level-${key}`]: "" }));
    }
    setEnrollments(prev => prev.map(e => {
      if (e.key !== key) return e;
      const updated = { ...e, ...patch };
      if (patch.courseId !== undefined) { updated.levelId = ""; }
      return updated;
    }));
  }

  // ── Blur handlers (Phase 2) ──
  // The Primary Member's details are required; the other parent's are optional but must be valid if entered.
  const blurField = useCallback((field: string, value: string) => {
    const parent = field.startsWith("mother") ? "mother" : field.startsWith("father") ? "father" : null;
    const optionalParent = parent !== null && primaryMemberRole !== parent;
    const label = parent === "mother" ? "Mother's name" : "Father's name";
    let msg = "";
    switch (field) {
      case "firstName":         msg = validatePersonName(value, "First name"); break;
      case "lastName":          msg = validatePersonName(value, "Last name"); break;
      case "dob":               msg = validateDob(value, courseMinimumAge, ageReferenceDate); break;
      case "grade":             msg = value ? "" : "Please select a grade."; break;
      case "curricYear":        msg = value ? "" : "Please select a curriculum year."; break;
      case "motherName":
      case "fatherName":        msg = optionalParent && !value.trim() ? "" : validatePersonName(value, label); break;
      case "motherPhone":
      case "fatherPhone":       msg = _validateMemberPhone(value, !optionalParent); break;
      case "motherEmail":
      case "fatherEmail":       msg = _validateEmail(value, !optionalParent); break;
      case "motherEmployer":
      case "fatherEmployer":    msg = value || optionalParent ? "" : "Please select an employer."; break;
      case "motherEmployerOther":
      case "fatherEmployerOther": msg = value.trim() ? "" : "Please specify your employer."; break;
      case "address":           msg = validateAddress(value); break;
      case "volunteerArea":     msg = value.trim() ? "" : "Please describe the volunteer area."; break;
    }
    setErrors(prev => ({ ...prev, [field]: msg }));
  }, [courseMinimumAge, ageReferenceDate, primaryMemberRole]);

  function parentErrors(
    role: PrimaryMemberRole,
    details: { name: string; phone: string; email: string; employer: string },
    employerChoice: string,
    employerOther: string,
  ): Errors {
    const isPrimary = primaryMemberRole === role;
    const label = role === "mother" ? "Mother's name" : "Father's name";
    const employerOtherError = employerChoice === "Other (please specify)" && !employerOther.trim()
      ? "Please specify your employer." : "";
    if (!isPrimary) {
      const entered = [details.name, details.phone, details.email, details.employer].some(value => value.trim());
      return {
        [`${role}Name`]: entered ? validatePersonName(details.name, label) : "",
        [`${role}Phone`]: _validateMemberPhone(details.phone, false),
        [`${role}Email`]: _validateEmail(details.email, false),
        [`${role}Employer`]: "",
        [`${role}EmployerOther`]: employerOtherError,
      };
    }
    return {
      [`${role}Name`]: validatePersonName(details.name, label),
      [`${role}Phone`]: validatePhone(details.phone),
      [`${role}Email`]: validateEmail(details.email),
      [`${role}Employer`]: details.employer ? "" : "Please select an employer.",
      [`${role}EmployerOther`]: employerOtherError,
    };
  }

  // Student details must pass before course selection opens.
  function detailErrors(minimumAge: number): Errors {
    return {
      primaryMemberRole: primaryMemberRole ? "" : "Choose the mother or father who is the Primary Member.",
      firstName:         validatePersonName(firstName, "First name"),
      lastName:          validatePersonName(lastName, "Last name"),
      dob:               validateDob(dob, minimumAge, ageReferenceDate),
      grade:             grade ? "" : "Please select a grade.",
      curricYear:        curricYear ? "" : "The curriculum year is not configured. Please contact the administration.",
      ...parentErrors("mother", registrationMother, motherEmployer, motherEmployerOther),
      ...parentErrors("father", registrationFather, fatherEmployer, fatherEmployerOther),
      address:           validateAddress(address),
      volunteerArea:     volunteerParent && !volunteerArea.trim()
        ? "Please describe the volunteer area." : "",
    };
  }

  // ── Phase 2: Validate all fields ──
  function validateAll(): boolean {
    const e: Errors = {
      ...detailErrors(courseMinimumAge),
      policyAgreed:      policyAgreed ? "" : "Please read and agree to the Gurukul policies before submitting.",
    };
    const chosenCourses = new Set<number>();
    enrollments.forEach(enrollment => {
      if (!enrollment.courseId) e[`course-${enrollment.key}`] = "Please select a course.";
      else if (chosenCourses.has(enrollment.courseId)) e[`course-${enrollment.key}`] = "This course is already selected. A course can be selected only once.";
      else if (!enrollment.levelId) e[`level-${enrollment.key}`] = "Please select a level.";
      if (enrollment.courseId) chosenCourses.add(enrollment.courseId);
    });
    if (!enrollments.length) e.enrollments = "Select at least one course.";
    setErrors(e);
    return !Object.values(e).some(Boolean);
  }

  // ── Student details → course selection: age, duplicate student and duplicate registration checks ──
  const studentIdentity = `${firstName.trim()}|${lastName.trim()}|${dob}`.toLowerCase();

  async function continueToCourses(confirmedDifferent = differentStudent) {
    const e = detailErrors(MIN_AGE);
    setErrors(e);
    setPossibleDuplicate("");
    if (Object.values(e).some(Boolean)) {
      focusFirstFieldError();
      return;
    }
    if (isExistingMember === false) {
      // A brand-new member cannot have students on file yet.
      setMatchedStudentCode(null);
      setMatchedStudentNotice("");
      setStudentIsNew(true);
      setDetailsConfirmed(true);
      return;
    }
    const memberId = resolvedMemberId;
    if (!memberId) {
      toast.error("Confirm the member record on the previous screen before continuing.");
      setPhase("member-check");
      return;
    }
    setCheckingDetails(true);
    try {
      const result = await adminApi.students.checkDuplicate({
        memberId, firstName: firstName.trim(), lastName: lastName.trim(), dob,
      });
      if (result.currentRegistration) {
        setAlreadyRegistered(result.currentRegistration);
        setPhase("already-registered");
        return;
      }
      if (result.possibleDuplicate && !(adminMode && confirmedDifferent === studentIdentity)) {
        setPossibleDuplicate(result.possibleDuplicate);
        return;
      }
      if (selectedExistingStudent) {
        // Chosen from the member's linked students (name and date of birth are locked).
        setMatchedStudentCode(selectedExistingStudent.studentCode);
        setMatchedStudentNotice("");
      } else {
        setMatchedStudentCode(result.student?.studentCode ?? null);
        setMatchedStudentNotice(result.student
          ? `${result.student.name} is already on file under your membership (${result.student.studentCode}). This registration will be added to that student record instead of creating a new one.`
          : "");
      }
      setStudentIsNew(result.student ? result.student.firstRegistration : true);
      setDetailsConfirmed(true);
    } catch (err) {
      if (isAccessExpired(err) && handleAccessExpired()) return;
      showError(err, "We could not check whether this student is already on file.");
    } finally {
      setCheckingDetails(false);
    }
  }

  function backToDetails() {
    setDetailsConfirmed(false);
    setMatchedStudentNotice("");
  }

  // ── Phase 1: Lookup ──
  function clearRegistrationIdentity() {
    lookupSequence.current++;
    registrationSequence.current++;
    setFoundMember(null);
    setMemberContextToken(null);
    setResolvedMemberId(null);
    setLinkedStudents([]);
    releasePrefilledStudent();
    setSelectedExistingStudent(null);
    setCurrentRegistration(null);
    setRegistrationError("");
    setExistingAction(null);
    setAccessStage("idle");
    setAccessError("");
    setAccessCode("");
    setLookupValue("");
    setContactEmail("");
    setExistingIdentifier("");
    setNeedsExistingIdentifier(false);
    setMaskedEmail("");
    setPhoneVerified("");
    setLookupError("");
    setLookupLoading(false);
    setLinkedLoading(false);
    setAddress("");
    setAddressConfirmed(false);
    setEditingAddress(false);
    setAddressSaving(false);
    setAddressSaveError("");
    setAddressParts({ ...EMPTY_ADDRESS });
    setAddressPartsErrors({});
    setMemberFirstName("");
    setMemberLastName("");
    setMemberEmail("");
    setMemberPhone("");
    setMemberEmployer("");
    setMemberEmployerOther("");
    setP1Errors({});
    setMembershipConfirmed(false);
    setMembershipError("");
    setMembershipRenewalOpted(false);
    setRenewalAlreadyApplied(false);
    setPrimaryMemberRole(null);
    setFirstName("");
    setLastName("");
    setDob("");
    setGrade("");
    setMotherName("");
    setMotherPhone("");
    setMotherEmail("");
    setMotherEmployer("");
    setMotherEmployerOther("");
    setFatherName("");
    setFatherPhone("");
    setFatherEmail("");
    setFatherEmployer("");
    setFatherEmployerOther("");
    setVolunteerParent(false);
    setVolunteerArea("");
    setPolicyAgreed(false);
    setErrors({});
    setDetailsConfirmed(false);
    setMatchedStudentCode(null);
    setMatchedStudentNotice("");
    setAlreadyRegistered(null);
    setAdvanceRenewal(false);
    setStudentIsNew(true);
  }

  function changeVerifiedContacts() {
    const phone = lookupValue;
    const email = contactEmail;
    clearRegistrationIdentity();
    setLookupValue(phone);
    setContactEmail(email);
    setPhoneVerified("");
    setMaskedEmail("");
    setPhoneVerificationError("");
    setContactEmailError("");
    setAccessStage("idle");
    setPublicStep("choice");
  }

  // Session expired: return to email verification with a clear explanation. Nothing has been
  // saved yet — a new member is created only when the registration is submitted.
  function handleAccessExpired(): boolean {
    if (adminMode) return false;
    changeVerifiedContacts();
    setPhase("member-check");
    setPhoneVerificationError("For your security, your verification expired. Please verify your email again to continue. Student details will need to be re-entered.");
    window.scrollTo({ top: 0, behavior: "smooth" });
    return true;
  }

  async function checkExistingEmail() {
    const digits = lookupValue.replace(/\D/g, "");
    const error = validateLookupInput(digits);
    if (error) { setLookupError(error); return; }
    setLookupError("");
    setPhoneVerificationError("");
    setLookupLoading(true);
    try {
      const result = await adminApi.members.existingEmailHint({
        phone: digits, ...(existingIdentifier.trim() ? { identifier: existingIdentifier.trim() } : {}),
      });
      setMaskedEmail(result.maskedEmail);
      setPublicStep("hint");
      setNeedsExistingIdentifier(false);
    } catch (err) {
      if (errorStatus(err) === 409) {
        setNeedsExistingIdentifier(errorCode(err) === "identifier-needed");
        setLookupError(errorMessage(err, "Enter your registered last name or Member ID."));
      } else if (errorStatus(err) === 404) {
        setLookupError("We couldn't find a membership associated with this mobile number. Please verify the number and try again, select New Member if you are not yet a BHT member, or contact the Temple administrator at gurukul@bhtohio.org.");
      } else {
        setLookupError(errorMessage(err, "We could not check this mobile number."));
      }
    } finally {
      setLookupLoading(false);
    }
  }

  async function requestEmailCode() {
    const digits = lookupValue.replace(/\D/g, "");
    const phoneError = validateLookupInput(digits);
    const emailError = isExistingMember ? "" : validateEmail(contactEmail);
    if (isExistingMember === null) {
      setMemberChoiceError("Please choose whether you are an existing or new member.");
      return;
    }
    setMemberChoiceError("");
    if (phoneError || emailError) {
      setLookupError(phoneError);
      setContactEmailError(emailError);
      return;
    }
    setLookupError("");
    setContactEmailError("");
    setPhoneVerificationError("");
    setAccessCode("");
    setLookupLoading(true);
    try {
      const result = await adminApi.members.requestEmailVerification({
        phone: digits,
        ...(!isExistingMember ? { email: contactEmail.trim() } : { identifier: existingIdentifier.trim() }),
        memberType: isExistingMember ? "existing" : "new",
      });
      setMaskedEmail(result.maskedEmail);
      setPublicStep("otp");
    } catch (err) {
      // The reason comes from the server: already on file, wait before asking again, and so on.
      setPhoneVerificationError(errorMessage(err, "We could not send a verification code. If you need help, contact the Temple administrator at gurukul@bhtohio.org."));
    } finally {
      setLookupLoading(false);
    }
  }

  async function verifyEmailCode() {
    const digits = lookupValue.replace(/\D/g, "");
    const code = accessCode.trim();
    if (!code) {
      setPhoneVerificationError("Enter the verification code sent to your email.");
      return;
    }
    setAccessLoading(true);
    setPhoneVerificationError("");
    const sequence = ++lookupSequence.current;
    try {
      const result = await adminApi.members.verifyEmailCode({
        phone: digits,
        ...(!isExistingMember ? { email: contactEmail.trim() } : { identifier: existingIdentifier.trim() }),
        code,
        memberType: isExistingMember ? "existing" : "new",
      });
      if (sequence !== lookupSequence.current) return;
      const shouldExist = isExistingMember === true;
      if (result.memberExists !== shouldExist) {
        setPhoneVerificationError(shouldExist
          ? "We could not verify the information provided. Please check your email address and phone number and try again. If you need help, contact the temple office at gurukul@bhtohio.org."
          : "We could not verify the information provided. Please use the existing-member option or contact the temple office at gurukul@bhtohio.org.");
        return;
      }
      setPhoneVerified(digits);
      setMemberPhone(formatMemberPhone(digits));
      if (!shouldExist) setMemberEmail(contactEmail.trim());
      setAccessStage("verified");
      setPublicStep("verified");
      if (!shouldExist) {
        setMembershipRenewalOpted(true);
        return;
      }

      const member = await adminApi.members.lookup(digits) as FoundMember;
      if (sequence !== lookupSequence.current) return;
      await showVerifiedExistingMember(member, "", sequence);
    } catch (err) {
      if (sequence === lookupSequence.current) {
        setPhoneVerificationError(errorStatus(err) === 400
          ? "The verification code is incorrect or has expired. Enter the code again or select Resend code to get a new one."
          : errorMessage(err, "We could not check your code."));
      }
    } finally {
      if (sequence === lookupSequence.current) setAccessLoading(false);
    }
  }

  // Staff opened the form for one student: find the member, then select the student once listed.
  const startStudentPending = useRef(Boolean(adminMode && startWith));
  useEffect(() => {
    if (!adminMode || !startWith) return;
    setIsExistingMember(true);
    setLookupValue(formatMemberPhone(startWith.memberPhone));
    void lookupMember(startWith.memberPhone);
  }, []); // startWith applies only when the form opens
  useEffect(() => {
    const student = startStudentPending.current && linkedStudents.find(s => s.studentCode === startWith?.studentCode);
    if (!student || !foundMember) return;
    startStudentPending.current = false;
    void selectLinkedStudent(student);
  }, [linkedStudents, foundMember]);

  const handleLookup = () => lookupMember(lookupValue);

  async function lookupMember(phone: string) {
    const val = phone.replace(/\D/g, "");
    const err = validateLookupInput(val);
    if (err) { setLookupError(err); return; }
    setLookupError("");
    setFoundMember(null);
    setMemberContextToken(null);
    setRenewalAlreadyApplied(false);
    setAddressConfirmed(false);
    setAddress("");
    setEditingAddress(false);
    setAddressSaving(false);
    setAddressSaveError("");
    setLinkedStudents([]);
    releasePrefilledStudent();
    setSelectedExistingStudent(null);
    setCurrentRegistration(null);
    setRegistrationError("");
    setExistingAction(null);
    setAccessStage("idle");
    setAccessError("");
    setAccessCode("");
    setLookupLoading(true);
    const sequence = ++lookupSequence.current;
    registrationSequence.current++;
    try {
      const m = await adminApi.members.lookup(val) as FoundMember;
      if (sequence !== lookupSequence.current) return;
      setFoundMember(m);
      setMemberContextToken(m.memberContextToken);
      setAddressParts(parseAddress(m.address));
      setAccessStage("verified");
      await loadLinkedStudents(m.id, sequence);
    } catch (err) {
      if (sequence === lookupSequence.current) {
        setFoundMember(null);
        setMemberContextToken(null);
        setLookupError(isMemberNotFoundError(err)
          ? "No member is on file with this phone number. Check the number, or add them as a new member."
          : errorMessage(err, "The member could not be looked up."));
      }
    } finally {
      if (sequence === lookupSequence.current) setLookupLoading(false);
    }
  }

  async function loadLinkedStudents(memberId: number, sequence = lookupSequence.current) {
    setLinkedLoading(true);
    try {
      const students = await adminApi.members.studentsByMember(memberId);
      if (sequence === lookupSequence.current) setLinkedStudents(students);
    } catch (err) {
      if (sequence === lookupSequence.current && isAccessExpired(err) && handleAccessExpired()) return;
      if (sequence === lookupSequence.current) {
        setLinkedStudents([]);
        setAccessError(errorMessage(err, "Your students could not be loaded."));
      }
    } finally {
      if (sequence === lookupSequence.current) setLinkedLoading(false);
    }
  }

  async function showVerifiedExistingMember(member: FoundMember, notice = "", sequence = lookupSequence.current) {
    if (sequence !== lookupSequence.current) return;
    setIsExistingMember(true);
    setFoundMember(member);
    setMemberContextToken(member.memberContextToken);
    setAddressParts(parseAddress(member.address));
    setAddress("");
    setAddressConfirmed(false);
    setEditingAddress(false);
    setAddressSaveError("");
    setMemberFirstName("");
    setMemberLastName("");
    setMemberEmail("");
    setMemberEmployer("");
    setMemberEmployerOther("");
    setP1Errors({});
    setMembershipRenewalOpted(false);
    setMembershipConfirmed(false);
    setLookupError(notice);
    await loadLinkedStudents(member.id, sequence);
  }

  async function selectLinkedStudent(student: LinkedStudent) {
    if (!foundMember) return;
    setSelectedExistingStudent(student);
    setCurrentRegistration(null);
    setRegistrationError("");
    setRegistrationLoading(true);
    setExistingAction(null);
    prefillFromStudent(student);
    const selectionSequence = ++registrationSequence.current;
    try {
      const summary = await adminApi.students.currentRegistration(student.studentCode, foundMember.id);
      if (selectionSequence !== registrationSequence.current) return;
      setCurrentRegistration(summary);
      setEditorSubjects(summary.subjects
        .filter(subject => isActiveEnrollmentStatus(subject.status))
        .map(subject => ({ courseLevelId: subject.courseLevelId, sectionId: subject.sectionId })));
    } catch (err) {
      if (selectionSequence === registrationSequence.current && isAccessExpired(err) && handleAccessExpired()) return;
      if (selectionSequence === registrationSequence.current && errorStatus(err) !== 404) {
        setRegistrationError(errorMessage(err, "The current registration could not be loaded."));
      }
    } finally {
      if (selectionSequence === registrationSequence.current) setRegistrationLoading(false);
    }
  }

  function activeCurrentSubjects(summary = currentRegistration) {
    return (summary?.subjects ?? []).filter(subject => isActiveEnrollmentStatus(subject.status));
  }

  function activeCourseIds(summary = currentRegistration) {
    return new Set(activeCurrentSubjects(summary).map(subject => subject.courseId));
  }

  async function saveExistingRegistration() {
    if (!foundMember || !currentRegistration || !existingAction || existingAction === "keep") return;
    const activeSubjects = activeCurrentSubjects();
    const proposed = editorSubjects.filter(subject => subject.courseLevelId !== "");
    const activeCourseSet = activeCourseIds();
    const courseIds = proposed.map(subject => meta?.courses.find(course =>
      course.levels.some(level => level.id === subject.courseLevelId),
    )?.id);
    const hasDuplicateCourse = courseIds.some((courseId, index) =>
      courseId !== undefined && courseIds.indexOf(courseId) !== index,
    );
    const addsActiveCourse = existingAction === "add" && courseIds.some(courseId =>
      courseId !== undefined && activeCourseSet.has(courseId),
    );
    if (hasDuplicateCourse || addsActiveCourse) {
      setEditorError("Choose each course only once, and do not add courses that are already active.");
      return;
    }
    if (!proposed.length) {
      setEditorError(existingAction === "add"
        ? "Choose a course that is not already active in this registration."
        : "Keep at least one subject, or choose Add More Subjects.");
      return;
    }
    const payloadSubjects = proposed.map(subject => ({
      courseLevelId: Number(subject.courseLevelId),
      sectionId: subject.sectionId,
    }));
    const expectedEnrollments = activeSubjects.map(subject => ({
      enrollmentId: subject.enrollmentId,
      courseLevelId: subject.courseLevelId,
      sectionId: subject.sectionId,
    }));
    setEditorSaving(true);
    setEditorError("");
    try {
      const updated = await adminApi.students.updateCurrentRegistration(
        currentRegistration.studentCode,
        foundMember.id,
        {
          mode: existingAction,
          subjects: payloadSubjects,
          expectedEnrollments,
        },
      );
      setCurrentRegistration(updated);
      setEditorSubjects(activeCurrentSubjects(updated).map(subject => ({
        courseLevelId: subject.courseLevelId,
        sectionId: subject.sectionId,
      })));
      setPhase("existing-done");
    } catch (err) {
      if (errorCode(err) === "records-changed") {
        try {
          const fresh = await adminApi.students.currentRegistration(currentRegistration.studentCode, foundMember.id);
          setCurrentRegistration(fresh);
          setEditorSubjects(activeCurrentSubjects(fresh).map(subject => ({
            courseLevelId: subject.courseLevelId,
            sectionId: subject.sectionId,
          })));
          setEditorError("Someone else changed these courses while you were editing. The latest courses are shown now. Review them and save again.");
        } catch (refreshError) {
          setEditorError(errorMessage(refreshError, "Someone else changed these courses, and the latest ones could not be loaded. Refresh the page."));
        }
      } else {
        setEditorError(errorMessage(err, "The courses could not be changed."));
      }
    } finally {
      setEditorSaving(false);
    }
  }

  async function saveUpdatedAddress() {
    if (!foundMember) return;
    const fieldErrors = validateAddressParts(addressParts);
    setAddressPartsErrors(fieldErrors);
    if (Object.keys(fieldErrors).length) {
      focusFirstFieldError();
      return;
    }
    const formatted = formatAddressParts(addressParts);
    const memberId = foundMember.id;
    const sequence = lookupSequence.current;
    setAddressSaving(true);
    setAddressSaveError("");
    try {
      await adminApi.members.patch(memberId, { address: formatted });
      if (sequence !== lookupSequence.current) return;
      setFoundMember({ ...foundMember, address: formatted });
      setAddress(formatted);
      setAddressConfirmed(true);
      setEditingAddress(false);
      toast.success("Address updated on your member record.");
    } catch (err) {
      if (sequence === lookupSequence.current && isAccessExpired(err) && handleAccessExpired()) return;
      if (sequence === lookupSequence.current) setAddressSaveError(errorMessage(err, "The address could not be saved."));
    } finally {
      if (sequence === lookupSequence.current) setAddressSaving(false);
    }
  }

  function clearStudentDetails() {
    studentPrefilled.current = false;
    for (const clear of [setFirstName, setLastName, setDob, setGrade, setVolunteerArea]) clear("");
    for (const parent of Object.values(parentSetters)) {
      for (const clear of Object.values(parent)) clear("");
    }
    setVolunteerParent(false);
    setErrors({});
  }

  // Lets go of the selected child. Details copied from their record go with them, so they are never
  // left in another child's registration; details the parent typed are kept.
  function releasePrefilledStudent() {
    setPrefillSource(null);
    if (studentPrefilled.current) clearStudentDetails();
  }

  // ── Pre-fill Phase 2 fields from an existing student record ──
  function prefillFromStudent(s: LinkedStudent) {
    setPrefillSource(s);
    studentPrefilled.current = true;
    // Split stored full name into first / last
    const nameParts = (s.name ?? "").trim().split(/\s+/);
    setFirstName(nameParts[0] ?? "");
    setLastName(nameParts.slice(1).join(" ") ?? "");
    setDob(s.dob ?? "");
    setGrade(s.grade ?? "");
    // The curriculum year is not copied: a returning student is registered for the
    // administrator-configured current year, never their previous year.
    // Mother
    setMotherName(s.motherName ?? "");
    setMotherPhone(formatMemberPhone(s.motherPhone ?? ""));
    setMotherEmail(s.motherEmail ?? "");
    const mEmp = s.motherEmployer ?? "";
    if (!mEmp || EMPLOYERS_LIST.includes(mEmp)) {
      setMotherEmployer(mEmp);
      setMotherEmployerOther("");
    } else {
      setMotherEmployer("Other (please specify)");
      setMotherEmployerOther(mEmp);
    }
    // Father
    setFatherName(s.fatherName ?? "");
    setFatherPhone(formatMemberPhone(s.fatherPhone ?? ""));
    setFatherEmail(s.fatherEmail ?? "");
    const fEmp = s.fatherEmployer ?? "";
    if (!fEmp || EMPLOYERS_LIST.includes(fEmp)) {
      setFatherEmployer(fEmp);
      setFatherEmployerOther("");
    } else {
      setFatherEmployer("Other (please specify)");
      setFatherEmployerOther(fEmp);
    }
    // Member address remains the source of truth; linked student addresses may be outdated.
    setVolunteerParent(s.volunteerParent ?? false);
    setVolunteerArea(s.volunteerArea ?? "");
    setErrors({});
  }

  // ── Derived: membership active state (shared across handlers and render) ──
  const memberIsActive = foundMember
    ? membershipStatus(foundMember.createdAt, undefined, foundMember.membershipYear).isActive
    : false;
  const memberExpiry = foundMember
    ? membershipExpiryLabel(foundMember.createdAt, foundMember.membershipYear)
    : null;
  const currentTempleYear = templeYear();
  // The verified member is the same parent on every student already linked to them.
  const recordedRoles = new Set(linkedStudents.map(student => student.primaryMemberRole).filter(
    (role): role is PrimaryMemberRole => role === "mother" || role === "father"));
  const recordedPrimaryRole: PrimaryMemberRole | null = isExistingMember === true && recordedRoles.size === 1
    ? [...recordedRoles][0] : null;
  // Advance renewal is offered to active members whose membership is not already extended.
  const canRenewInAdvance = isExistingMember === true && !!foundMember && memberIsActive && membershipFee !== null &&
    membershipEndYear(new Date(foundMember.createdAt), foundMember.membershipYear) <= currentTempleYear;
  const memberValidated = isExistingMember === true && foundMember?.validationStatus?.trim().toLowerCase() === "validated";
  // The current year's membership fee was billed (e.g. when the member joined) but is not paid yet.
  const membershipPaymentPending = isExistingMember === true &&
    (foundMember?.memFeeStatus === "Pending" || foundMember?.memFeeStatus === "Overdue");
  // Membership fee lines for this registration, by membership year.
  const membershipFeeYears = [
    ...(membershipRenewalOpted && !(isExistingMember === true && foundMember?.memFeeStatus === "Paid") ? [currentTempleYear] : []),
    ...(advanceRenewal && canRenewInAdvance ? [currentTempleYear + 1] : []),
  ];

  // ── Phase 1 → Phase 2 ──
  async function handleAdvanceToForm() {
    if (advanceInFlight.current) return;
    if (isExistingMember === null) {
      setMemberChoiceError("Please select whether you are an existing temple member.");
      focusFirstFieldError();
      return;
    }
    setMemberChoiceError("");
    if (isExistingMember === true) {
      if (!foundMember) {
        setLookupError("Look up your member record before continuing.");
        focusFirstFieldError();
        return;
      }
      if (selectedExistingStudent && currentRegistration) {
        if (!adminMode) {
          setRegistrationError(`${selectedExistingStudent.name} is already registered for this curriculum year. Choose another student or Add New Student.`);
          return;
        }
        if (!existingAction) {
          setMemberChoiceError("Choose one of the actions for this student's current registration.");
          return;
        }
        setResolvedMemberId(foundMember.id);
        setMemberContextToken(foundMember.memberContextToken);
        setEditorError("");
        if (existingAction === "keep") {
          setPhase("existing-done");
        } else {
          const active = activeCurrentSubjects();
          setEditorSubjects(existingAction === "change"
            ? active.map(subject => ({ courseLevelId: subject.courseLevelId, sectionId: subject.sectionId }))
            : []);
          setPhase("existing-editor");
        }
        return;
      }
      if (!adminMode && accessStage !== "verified") {
        setAccessError("Verify your email address before continuing.");
        return;
      }
      if (!addressConfirmed || address !== foundMember.address?.trim()) {
        setAddressSaveError("Confirm the address on file or save an updated address to continue.");
        focusFirstFieldError();
        return;
      }
      if (!memberIsActive) {
        setMembershipError("Please renew your membership before continuing. An active membership is required to register a student.");
        focusFirstFieldError();
        return;
      }
      if (!foundMember.memberContextToken) {
        setMembershipError("Your member lookup has expired. Look up your member record again.");
        focusFirstFieldError();
        return;
      }
      setResolvedMemberId(foundMember.id);
      setMemberContextToken(foundMember.memberContextToken);
    } else {
      if (membershipFee === null) {
        setMembershipError("The annual membership fee has not been set yet. Please contact the Temple administration.");
        return;
      }
      // Don't let a parent fill in the whole form for a closed public registration window.
      if (!adminMode && registrationOpen !== true) {
        setMemberChoiceError(registrationSettingsError || "Registration is currently closed. Please contact the administration for assistance.");
        focusFirstFieldError();
        return;
      }
      const fieldErrors = validateAddressParts(addressParts);
      setAddressPartsErrors(fieldErrors);
      const firstNameErr = validatePersonName(memberFirstName, "First name");
      const lastNameErr = validatePersonName(memberLastName, "Last name");
      const emailErr = validateEmail(memberEmail);
      const verifiedMemberPhone = adminMode ? memberPhone : formatMemberPhone(phoneVerified);
      const phoneErr = validatePhone(verifiedMemberPhone);
      const employerErr = !memberEmployer
        ? "Please select an employer."
        : memberEmployer === "Other (please specify)" && !memberEmployerOther.trim()
          ? "Please specify your employer." : "";
      const newErrors: Errors = { memberFirstName: firstNameErr, memberLastName: lastNameErr, memberEmail: emailErr, memberPhone: phoneErr, memberEmployer: employerErr };
      setP1Errors(newErrors);
      setMembershipError(membershipConfirmed ? "" : "Please acknowledge the annual membership fee to continue.");
      if (Object.values(newErrors).some(Boolean) || Object.keys(fieldErrors).length || !membershipConfirmed) {
        focusFirstFieldError();
        return;
      }
      // Check if the phone number is already registered as a member
      if (adminMode && verifiedMemberPhone.trim()) {
        const digits = verifiedMemberPhone.replace(/\D/g, "");
        advanceInFlight.current = true;
        setAdvancingMember(true);
        try {
          const member = await adminApi.members.lookup(digits) as FoundMember;
          const sequence = ++lookupSequence.current;
          await showVerifiedExistingMember(
            member,
            "This verified phone is already linked to a member account. We’ve switched you to the existing-member path.",
            sequence,
          );
          return;
        } catch (err) {
          if (!isMemberNotFoundError(err)) {
            setP1Errors({
              memberPhone: errorMessage(err, "We could not check this phone number."),
            });
            focusFirstFieldError();
            return;
          }
          // A confirmed 404 is the only lookup failure that permits member creation.
        } finally {
          advanceInFlight.current = false;
          setAdvancingMember(false);
        }
      }
      setP1Errors({});
      // Nothing is saved here: the member is created with the student when the registration is submitted.
      setResolvedMemberId(null);
      setMemberContextToken(null);
      setAddress(formatAddressParts(addressParts));
      setAddressConfirmed(true);
    }
    setMembershipError("");
    setDetailsConfirmed(false);
    setMatchedStudentCode(null);
    setMatchedStudentNotice("");
    if (recordedPrimaryRole) {
      setPrimaryMemberRole(recordedPrimaryRole);
      applyPrimaryMember(recordedPrimaryRole, null);
    }
    setPhase("form");
  }

  // ── Phase 2: Submit ──
  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!detailsConfirmed) {
      void continueToCourses();
      return;
    }

    if (!addressConfirmed || !address.trim()) {
      setAddressSaveError("Please confirm or enter your address before registering.");
      setPhase("member-check");
      focusFirstFieldError();
      return;
    }
    if (!validateAll()) {
      focusFirstFieldError();
      return;
    }

    const validEnrollments = enrollments.filter(e => e.courseId && e.levelId);

    setSaving(true);
    try {
      const memberId = isExistingMember ? resolvedMemberId : null;
      const token = isExistingMember ? memberContextToken ?? foundMember?.memberContextToken : undefined;
      // A new member is sent with the registration and created together with the student.
      let newMember: { firstName: string; lastName: string; email: string; phone: string; employer?: string } | undefined;
      if (!isExistingMember) {
        newMember = {
          firstName: memberFirstName.trim(),
          lastName: memberLastName.trim(),
          email: memberEmail.trim(),
          phone: (adminMode ? memberPhone : phoneVerified).replace(/\D/g, ""),
          employer: effectiveMemberEmployer || undefined,
        };
        const memberErrors: Errors = {
          memberFirstName: validatePersonName(memberFirstName, "First name"),
          memberLastName: validatePersonName(memberLastName, "Last name"),
          memberEmail: validateEmail(newMember.email),
          memberPhone: validatePhone(newMember.phone),
        };
        setP1Errors(memberErrors);
        if (Object.values(memberErrors).some(Boolean)) {
          setPhase("member-check");
          focusFirstFieldError();
          return;
        }
      }
      if ((isExistingMember && (!memberId || !token)) || !primaryMemberRole) {
        throw new Error("Select a Primary Member and confirm the member record on the previous screen.");
      }

      // Compute the membership fee decision for audit / record-keeping
      const membershipFeeDecision = !isExistingMember
        ? "New Member"
        : renewalAlreadyApplied
          ? "Existing Member Renewal — Membership Fee Required"
          : advanceRenewal && canRenewInAdvance
            ? "Existing Active Member — Advance Renewal for Next Year"
            : "Existing Active Member — Membership Fee Not Required";

      const result = await adminApi.students.register({
        firstName:          firstName.trim(),
        lastName:           lastName.trim(),
        dob,
        grade,
        curriculumYear:     curricYear || undefined,
        memberId:           memberId ?? undefined,
        memberContextToken: token,
        newMember,
        primaryMemberRole,
        registrationSource: adminMode ? "admin" : "public",
        membershipFeeDecision,
        motherName:     registrationMother.name.trim(),
        motherPhone:    registrationMother.phone.replace(/\D/g, ""),
        motherEmail:    registrationMother.email.trim(),
        motherEmployer: effectiveMotherEmployer || undefined,
        fatherName:     registrationFather.name.trim(),
        fatherPhone:    registrationFather.phone.replace(/\D/g, ""),
        fatherEmail:    registrationFather.email.trim(),
        fatherEmployer: effectiveFatherEmployer || undefined,
        address:        address.trim(),
        volunteerParent,
        volunteerArea:  volunteerParent ? volunteerArea.trim() : undefined,
        studentCode:    matchedStudentCode ?? undefined,
        advanceMembershipRenewal: advanceRenewal && canRenewInAdvance,
        policyAccepted: policyAgreed,
        allowPossibleDuplicate: adminMode && differentStudent === studentIdentity ? true : undefined,
        enrollments:    validEnrollments.map(e => ({
          courseLevelId: Number(e.levelId),
          sectionId:     null,   // sections are assigned by administrators after registration
        })),
      });

      onSuccess(result.studentCode, `${firstName.trim()} ${lastName.trim()}`, {
        memberId:    result.memberId,
        isNewMember: result.isNewMember || isExistingMember === false,
        balance:     result.balance,
        confirmationEmail: result.confirmationEmail,
      });
    } catch (err: unknown) {
      if (!isExistingMember && errorStatus(err) === 409 && errorCode(err) === "identity-exists") {
        if (adminMode) {
          showError(err, "The member could not be added.");
        } else {
          setPhoneVerificationError("We could not complete new-member registration. Please contact the temple office at gurukul@bhtohio.org for assistance.");
        }
        setPhase("member-check");
        return;
      }
      if (errorCode(err) === "possible-duplicate" && err instanceof Error) {
        setPossibleDuplicate(err.message);
        setDetailsConfirmed(false);
        return;
      }
      if (isAccessExpired(err) && handleAccessExpired()) return;
      // One registration per student per curriculum year: show the existing one instead.
      if (errorCode(err) === "current-session-exists" && resolvedMemberId) {
        try {
          const existing = await adminApi.students.checkDuplicate({
            memberId: resolvedMemberId, firstName: firstName.trim(), lastName: lastName.trim(), dob,
          });
          if (existing.currentRegistration) {
            setAlreadyRegistered(existing.currentRegistration);
            setPhase("already-registered");
            return;
          }
        } catch { /* fall through to the generic message */ }
        showError(err, "This student is already registered for this school year.");
        return;
      }
      showError(err, "The registration could not be completed.");
    } finally {
      setSaving(false);
    }
  }

  const inputCls  = "w-full text-sm border border-border rounded-lg px-3 py-2 focus:outline-none focus:border-primary bg-white";
  const selectCls = inputCls;

  const inputErr = (field: string) =>
    errors[field]
      ? "border-red-400 focus:border-red-500"
      : "";

  const inputClsFor = (field: string) =>
    `${inputCls} ${inputErr(field)}`;

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <Loader2 className="w-6 h-6 animate-spin text-primary" />
      </div>
    );
  }

  if (phase === "already-registered" && alreadyRegistered) {
    return (
      <div className="space-y-5">
        <SectionLabel icon={<BookOpen className="w-4 h-4" />} title="Already Registered" />
        <CurrentRegistrationCard
          summary={alreadyRegistered}
          selectedAction={null}
          onSelectAction={() => undefined}
          onChangeSelection={() => {
            setAlreadyRegistered(null);
            setSelectedExistingStudent(null);
            setCurrentRegistration(null);
            setPrefillSource(null);
            clearStudentDetails();
            setPhase("member-check");
          }}
          readOnly
        />
        <p className="text-sm text-muted-foreground">
          Contact the Gurukul Administration at{" "}
          <a href="mailto:gurukul@bhtohio.org" className="text-primary underline">gurukul@bhtohio.org</a> to request subject changes.
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => { setAlreadyRegistered(null); setDetailsConfirmed(false); setPhase("form"); }}>
            Edit student details
          </Button>
          <Button type="button" onClick={() => {
            setAlreadyRegistered(null);
            setSelectedExistingStudent(null);
            setCurrentRegistration(null);
            setPrefillSource(null);
            clearStudentDetails();
            setPhase("member-check");
          }}>
            Register a different student
          </Button>
        </div>
      </div>
    );
  }

  // Admin-only: change an existing registration's subjects (parents never reach this phase).
  if (phase === "existing-editor" && currentRegistration) {
    const activeCourseSet = activeCourseIds();
    const selectableCourses = meta?.courses.filter(course =>
      existingAction !== "add" || !activeCourseSet.has(course.id),
    ) ?? [];
    return (
      <div className="space-y-5">
        <SectionLabel icon={<BookOpen className="w-4 h-4" />} title={existingAction === "add" ? "Add Subjects" : "Change Registration"} />
        <div className="rounded-xl border border-blue-200 bg-blue-50 p-4">
          <p className="font-semibold text-secondary">{currentRegistration.studentName} · Current registration</p>
          <p className="text-xs text-muted-foreground">
            Registered {formatRegistrationDate(currentRegistration.registeredAt)}
            {currentRegistration.curriculumYear ? ` · ${currentRegistration.curriculumYear}` : ""}
          </p>
        </div>
        {existingAction === "add" && (
          <p className="text-sm text-muted-foreground">Only courses not already active in this registration are available to add.</p>
        )}
        <div className="space-y-3">
          {editorSubjects.map((draft, index) => {
            const selectedLevel = meta?.courses.flatMap(course => course.levels).find(level => level.id === draft.courseLevelId);
            return (
              <div key={index} className="grid grid-cols-1 gap-2 rounded-xl border border-border p-3 sm:grid-cols-[1fr_1fr_1fr_auto]">
                <select
                  value={draft.courseLevelId}
                  onChange={event => setEditorSubjects(previous => previous.map((item, itemIndex) =>
                    itemIndex === index ? { courseLevelId: event.target.value ? Number(event.target.value) : "", sectionId: null } : item,
                  ))}
                  className={selectCls}
                  aria-label="Course and level"
                >
                  <option value="">Select a course and level</option>
                  {selectableCourses.map(course => (
                    <optgroup key={course.id} label={course.name}>
                      {course.levels.map(level => (
                        <option key={level.id} value={level.id} disabled={level.full && !activeCurrentSubjects().some(subject => subject.courseLevelId === level.id)}>
                          Level {level.levelNumber} · {level.className}{level.full ? " (full)" : ""}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
                <div className="self-center text-sm text-muted-foreground">{selectedLevel?.className ?? "Choose a level"}</div>
                <select
                  value={draft.sectionId ?? ""}
                  onChange={event => setEditorSubjects(previous => previous.map((item, itemIndex) =>
                    itemIndex === index ? { ...item, sectionId: event.target.value ? Number(event.target.value) : null } : item,
                  ))}
                  disabled={!selectedLevel?.sections.length}
                  className={selectCls}
                  aria-label="Section"
                >
                  <option value="">No section</option>
                  {selectedLevel?.sections.map(section => <option key={section.id} value={section.id}>{section.sectionName}</option>)}
                </select>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setEditorSubjects(previous => previous.filter((_, itemIndex) => itemIndex !== index))}
                  aria-label="Remove subject"
                  className="gap-1"
                >
                  <Trash2 className="h-4 w-4" /> Remove
                </Button>
              </div>
            );
          })}
          <TimingConflictNotice courses={[
            ...(existingAction === "add" ? activeCurrentSubjects().map(subject => subject.courseLevelId) : []),
            ...editorSubjects.map(subject => subject.courseLevelId),
          ].map(levelId => meta?.courses.find(course => course.levels.some(level => level.id === levelId)))} />
          <Button
            type="button"
            variant="outline"
            onClick={() => setEditorSubjects(previous => [...previous, { courseLevelId: "", sectionId: null }])}
            className="gap-2"
          >
            <Plus className="h-4 w-4" /> Add Subject
          </Button>
        </div>
        {editorError && <p className="text-sm text-red-700" role="alert">{editorError}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={editorSaving} onClick={() => setPhase("member-check")}>Back</Button>
          <Button type="button" disabled={editorSaving || !editorSubjects.length} onClick={saveExistingRegistration} className="gap-2">
            {editorSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
            {editorSaving ? "Saving…" : existingAction === "add" ? "Add Subjects" : "Save Registration Changes"}
          </Button>
        </div>
      </div>
    );
  }

  if (phase === "existing-done" && currentRegistration) {
    return (
      <div className="space-y-5">
        <div className="rounded-xl border border-green-200 bg-green-50 p-4">
          <p className="font-semibold text-green-900">
            {existingAction === "keep" ? "Current registration kept unchanged" : "Registration updated"}
          </p>
          <p className="text-sm text-green-800">No new student registration was created.</p>
        </div>
        <CurrentRegistrationCard
          summary={currentRegistration}
          selectedAction={existingAction}
          onSelectAction={() => undefined}
          onChangeSelection={() => {
            setSelectedExistingStudent(null);
            setCurrentRegistration(null);
            releasePrefilledStudent();
            setExistingAction(null);
            setPhase("member-check");
          }}
          readOnly
        />
        <div className="flex justify-end">
          <Button type="button" onClick={() => setPhase("member-check")}>Return to Registration</Button>
        </div>
      </div>
    );
  }

  if (!adminMode && phase === "member-check" && publicStep !== "verified") {
    if (publicStep === "choice" && registrationOpen === false) {
      const today = templeToday();
      const reason = registrationSettingsError
        || (registrationOpenDate && today < registrationOpenDate
          ? `Registration for the ${curricYear} curriculum year opens on ${formatIsoDate(registrationOpenDate)}.`
          : registrationCloseDate && today > registrationCloseDate
            ? `Registration for the ${curricYear} curriculum year closed on ${formatIsoDate(registrationCloseDate)}.`
            : "Registration is currently closed.");
      return (
        <div className="flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-4" role="alert">
          <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-600" />
          <div>
            <p className="text-sm font-semibold text-red-800">{reason}</p>
            {!/contact/i.test(reason) && (
              <p className="mt-0.5 text-sm text-red-700">Please contact the Gurukul Administration at gurukul@bhtohio.org for assistance.</p>
            )}
          </div>
        </div>
      );
    }
    if (publicStep === "choice") {
      return (
        <div className="space-y-5">
          <div>
            <p className="text-sm font-semibold text-secondary mb-3">Are you an Existing BHT Member or a New Member?</p>
            <div className="flex gap-3">
              {([true, false] as const).map(value => (
                <button
                  key={String(value)}
                  type="button"
                  onClick={() => {
                    clearRegistrationIdentity();
                    setIsExistingMember(value);
                    setMembershipRenewalOpted(!value);
                    setMemberChoiceError("");
                    setPhoneVerificationError("");
                  }}
                  className={`flex-1 rounded-xl border-2 px-4 py-3 text-sm font-semibold transition-colors ${
                    isExistingMember === value ? "border-primary bg-primary/5 text-secondary" : "border-border bg-white text-secondary hover:border-primary"
                  }`}
                >
                  {value ? "Existing BHT Member" : "New Member"}
                </button>
              ))}
            </div>
            {memberChoiceError && <FieldError msg={memberChoiceError} />}
            {registrationSettingsError && <FieldError msg={registrationSettingsError} />}
          </div>
          {/* Contact fields appear only after the parent chooses Existing or New Member. */}
          {isExistingMember !== null && <>
          <Field
            label={isExistingMember ? "Mobile phone number registered with your BHT membership" : "Mobile Phone Number"}
            required
            error={lookupError}
          >
            <input
              type="tel"
              value={lookupValue}
              disabled={lookupLoading}
              onChange={event => { setLookupValue(formatMemberPhone(event.target.value)); setLookupError(""); setPhoneVerificationError(""); setContactEmailError(""); setNeedsExistingIdentifier(false); }}
              placeholder="(614) 555-0100"
              maxLength={20}
              autoComplete="tel"
              className={`${inputCls} ${lookupError ? "border-red-400" : ""}`}
            />
            <p className="mt-1 text-xs text-muted-foreground">For a number in India, start with +91.</p>
          </Field>
          {needsExistingIdentifier && isExistingMember && (
            <Field label="Registered last name or Member ID" required>
              <input
                value={existingIdentifier}
                onChange={event => { setExistingIdentifier(event.target.value); setLookupError(""); }}
                autoComplete="family-name"
                className={inputCls}
                placeholder="Last name or Member ID"
              />
            </Field>
          )}
          {isExistingMember === false && <Field label="Email Address" required error={contactEmailError}>
            <input
              type="email"
              value={contactEmail}
              disabled={lookupLoading}
              onChange={event => { setContactEmail(event.target.value); setPhoneVerificationError(""); setContactEmailError(""); }}
              placeholder="your@email.com"
              autoComplete="email"
              className={`${inputCls} ${contactEmailError ? "border-red-400" : ""}`}
            />
          </Field>}
          {phoneVerificationError && <p className="text-sm text-amber-900" role="alert">{phoneVerificationError}</p>}
          <Button type="button" onClick={() => void (isExistingMember ? checkExistingEmail() : requestEmailCode())} disabled={lookupLoading} className="w-full gap-2">
            {lookupLoading && <Loader2 className="h-4 w-4 animate-spin" />} {isExistingMember ? "Find My Membership" : "Continue with Member Verification"}
          </Button>
          </>}
        </div>
      );
    }
    if (publicStep === "hint") {
      return (
        <div className="space-y-4">
          <h3 className="text-lg font-semibold text-secondary">Verification Required</h3>
          <p className="text-sm text-muted-foreground">We found a membership associated with this mobile number. A verification code will be sent to the email address registered with the membership:</p>
          <p className="font-semibold text-secondary">{maskedEmail}</p>
          {phoneVerificationError && <p className="text-sm text-red-700" role="alert">{phoneVerificationError}</p>}
          <Button type="button" onClick={() => void requestEmailCode()} disabled={lookupLoading} className="w-full gap-2">
            {lookupLoading && <Loader2 className="h-4 w-4 animate-spin" />} Continue with Member Verification
          </Button>
          <button type="button" className="text-sm text-primary underline" onClick={changeVerifiedContacts}>Change mobile number</button>
          <a className="block text-sm text-primary underline" href="mailto:gurukul@bhtohio.org?subject=Membership%20email%20update">I no longer have access to this email</a>
          <p className="text-xs text-muted-foreground">Contact the temple office to have an administrator update your email. You cannot change it here.</p>
        </div>
      );
    }
    return (
      <div className="space-y-4">
        <p className="text-sm font-semibold text-secondary">Enter Verification Code</p>
        <p className="text-sm text-muted-foreground">We sent a verification code to {maskedEmail || "your email address"}.</p>
        <input
          value={accessCode}
          disabled={accessLoading || lookupLoading}
          onChange={event => { setAccessCode(event.target.value); setPhoneVerificationError(""); }}
          onKeyDown={event => event.key === "Enter" && void verifyEmailCode()}
          inputMode="numeric"
          autoComplete="one-time-code"
          aria-label="Email verification code"
          placeholder="Verification code"
          className={`${inputCls} ${phoneVerificationError ? "border-red-400" : ""}`}
        />
        {phoneVerificationError && <p className="text-sm text-red-700" role="alert">{phoneVerificationError}</p>}
        <div className="flex flex-wrap justify-between gap-2">
          <Button type="button" variant="outline" onClick={changeVerifiedContacts} disabled={accessLoading}>Change {isExistingMember ? "mobile number" : "phone or email"}</Button>
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={() => void requestEmailCode()} disabled={lookupLoading || accessLoading}>
              {lookupLoading && <Loader2 className="mr-1 h-4 w-4 animate-spin" />} Resend code
            </Button>
            <Button type="button" onClick={() => void verifyEmailCode()} disabled={accessLoading || lookupLoading} className="gap-2">
              {accessLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />} Verify & Continue
            </Button>
          </div>
        </div>
        {isExistingMember && <a className="text-sm text-primary underline" href="mailto:gurukul@bhtohio.org?subject=Membership%20email%20update">I no longer have access to this email</a>}
      </div>
    );
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // PHASE 1: Temple Member Check
  // ─────────────────────────────────────────────────────────────────────────────
  if (phase === "member-check") {
    return (
      <div className="space-y-6">
        <SectionLabel icon={<Users className="w-4 h-4" />} title="Temple Membership" />
        {!adminMode && publicStep === "verified" && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-green-200 bg-green-50 px-3 py-2">
            <p className="text-sm text-green-900">Email verified: {maskedEmail}</p>
            <Button type="button" variant="outline" onClick={changeVerifiedContacts}>Change {isExistingMember ? "mobile number" : "phone or email"}</Button>
          </div>
        )}
        {!adminMode && lookupError && (
          <p className="rounded-lg border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900" role="status">{lookupError}</p>
        )}
        {!adminMode && phoneVerificationError && (
          <p className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" role="alert">{phoneVerificationError}</p>
        )}

        {/* Admins retain the immediate member-check flow. Public visitors have
            already made this choice before verifying their email and contacts. */}
        {adminMode && <div>
          <p className="text-sm font-semibold text-secondary mb-3">
            Are you an existing Bhartiya Hindu Temple member?
            <span className="text-red-500 ml-0.5">*</span>
          </p>
          <div
            className="flex gap-3"
            data-field-error={memberChoiceError ? "true" : undefined}
            tabIndex={memberChoiceError ? -1 : undefined}
          >
            {([true, false] as const).map(v => (
              <button
                key={String(v)}
                type="button"
                onClick={() => {
                  setIsExistingMember(v);
                  setMemberChoiceError("");
                  setP1Errors({});
                  setMembershipRenewalOpted(v === false);
                  setFoundMember(null);
                  setLookupValue("");
                  setLookupError("");
                  setLinkedStudents([]);
                  releasePrefilledStudent();
                  setSelectedExistingStudent(null);
                  setCurrentRegistration(null);
                  registrationSequence.current++;
                  setAccessStage("idle");
                  setAccessError("");
                  setAccessCode("");
                  setExistingAction(null);
                  setRegistrationError("");
                  setMembershipConfirmed(false);
                  setMembershipError("");
                  lookupSequence.current++;
                  setLookupLoading(false);
                  setLinkedLoading(false);
                  setAddress("");
                  setAddressConfirmed(false);
                  setEditingAddress(false);
                  setAddressSaving(false);
                  setAddressParts({ ...EMPTY_ADDRESS });
                  setAddressPartsErrors({});
                  setAddressSaveError("");
                  setResolvedMemberId(null);
                  setMemberContextToken(null);
                }}
                className={`flex-1 py-3 rounded-xl text-sm font-semibold border-2 transition-all flex items-center justify-center gap-2 ${
                  isExistingMember === v
                    ? "border-primary bg-primary text-white shadow-sm"
                    : "border-border text-muted-foreground hover:border-primary/40 bg-white"
                }`}
              >
                {v
                  ? <><UserCheck className="w-4 h-4" /> Yes, I am a member</>
                  : <><UserPlus className="w-4 h-4" /> No, I am new</>
                }
              </button>
            ))}
          </div>
          {memberChoiceError && <p className="mt-2 text-xs text-red-600" role="alert">{memberChoiceError}</p>}
          {registrationSettingsError && (
            <p className="mt-2 text-xs text-red-600" role="alert">{registrationSettingsError}</p>
          )}
          {/* Administrators may register outside the public registration window. */}
          {registrationOpen === false && !registrationSettingsError && (
            <p className="mt-2 text-xs text-amber-700" role="status">
              Public registration is currently closed. As an administrator you can still register students.
            </p>
          )}
        </div>}

        {/* Existing member: lookup by phone */}
        {isExistingMember === true && (
          <div className="space-y-3">
            {adminMode && <>
            <div className="p-4 rounded-xl bg-green-50 border border-green-200 space-y-3">
              <p className="text-xs font-bold text-green-800 uppercase tracking-wide">Member Lookup</p>
              <p className="text-sm text-green-700">
                Enter the phone number registered with your temple membership to locate your record.
              </p>
              <div className="flex gap-2">
                <div className="flex-1 space-y-1">
                  <input
                    type="tel"
                    value={lookupValue}
                    onChange={e => {
                      lookupSequence.current++;
                      setLookupValue(formatMemberPhone(e.target.value));
                      setLookupError("");
                      setFoundMember(null);
                      setAccessStage("idle");
                      setAccessError("");
                      setAccessCode("");
                      setResolvedMemberId(null);
                      setMemberContextToken(null);
                      setLinkedStudents([]);
                      releasePrefilledStudent();
                      setSelectedExistingStudent(null);
                      setCurrentRegistration(null);
                      registrationSequence.current++;
                      setExistingAction(null);
                      setRegistrationError("");
                      setAddress("");
                      setAddressConfirmed(false);
                      setAddressSaveError("");
                      setEditingAddress(false);
                      setAddressSaving(false);
                      setLookupLoading(false);
                      setLinkedLoading(false);
                    }}
                    onKeyDown={e => e.key === "Enter" && handleLookup()}
                    placeholder="(614) 555-0100"
                    maxLength={20}
                    className={`${inputCls} ${lookupError ? "border-red-400" : ""}`}
                    aria-invalid={!!lookupError}
                    data-field-error={lookupError ? "true" : undefined}
                  />
                  <FieldError msg={lookupError} />
                </div>
                <Button
                  type="button"
                  onClick={handleLookup}
                  disabled={lookupLoading}
                  className="gap-1.5 shrink-0 self-start"
                >
                  {lookupLoading
                    ? <Loader2 className="w-4 h-4 animate-spin" />
                    : <><Search className="w-4 h-4" /> Find Me</>
                  }
                </Button>
              </div>

              {foundMember && (
                <div className="flex items-center gap-3 p-3 bg-white rounded-lg border border-green-300">
                  <UserCheck className="w-5 h-5 text-green-600 shrink-0" />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <p className="text-sm font-semibold text-secondary">{foundMember.name ?? "Member"}</p>
                    </div>
                    <p className="text-xs text-muted-foreground truncate">
                      {foundMember.phone ? formatMemberPhone(foundMember.phone) : "Member record located"}
                    </p>
                  </div>
                  <span className="ml-auto text-xs font-semibold text-green-700 bg-green-100 px-2 py-0.5 rounded-full shrink-0">
                    Found ✓
                  </span>
                </div>
              )}
            </div>
            </>}

            {foundMember && !adminMode && (
              <div className="flex items-center gap-3 rounded-xl border border-green-200 bg-green-50 p-3">
                <UserCheck className="h-5 w-5 shrink-0 text-green-700" />
                <div>
                  <p className="text-sm font-semibold text-green-950">{foundMember.name ?? "Temple member"}</p>
                  <p className="text-xs text-green-800">{formatMemberPhone(foundMember.phone ?? phoneVerified)}</p>
                </div>
              </div>
            )}

            {foundMember && (adminMode || accessStage === "verified") && (
              <div className="p-4 rounded-xl bg-white border border-border space-y-3">
                <p className="text-sm font-bold text-secondary">Verify your home address</p>
                <p className="text-xs text-muted-foreground">Please check the address currently on your member record before continuing.</p>
                <div
                  className="rounded-lg bg-gray-50 border border-border px-3 py-2 text-sm text-secondary whitespace-pre-wrap"
                  data-field-error={addressSaveError ? "true" : undefined}
                  tabIndex={addressSaveError ? -1 : undefined}
                >
                  {foundMember.address?.trim() || "No address on file. Please add your complete address."}
                </div>
                {addressConfirmed && !editingAddress ? (
                  <p className="text-sm text-green-700 flex items-center gap-1"><CheckCircle2 className="w-4 h-4" /> Address confirmed</p>
                ) : null}
                {!editingAddress ? (
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" onClick={() => {
                      if (!isCompleteAddress(foundMember.address)) { setAddressSaveError("The address on file needs a street, city, 2-letter state and ZIP. Please update it."); return; }
                      setAddress(foundMember.address!.trim());
                      setAddressConfirmed(true);
                      setAddressSaveError("");
                    }} disabled={!foundMember.address?.trim()} className="gap-1.5">
                      <CheckCircle2 className="w-4 h-4" /> Confirm Address
                    </Button>
                    <Button type="button" variant="outline" onClick={() => {
                      setEditingAddress(true);
                      setAddressConfirmed(false);
                      setAddressParts(parseAddress(foundMember.address));
                      setAddressPartsErrors({});
                      setAddressSaveError("");
                    }}>
                      Update Address
                    </Button>
                  </div>
                ) : (
                  <div className="space-y-3">
                    <p className="text-xs text-muted-foreground">Enter your complete updated address, including street, city, state and ZIP.</p>
                    <AddressFields
                      value={addressParts}
                      onChange={next => { setAddressParts(next); setAddressPartsErrors({}); setAddressSaveError(""); }}
                      errors={addressPartsErrors}
                    />
                    <div className="flex gap-2">
                      <Button type="button" onClick={saveUpdatedAddress} disabled={addressSaving} className="gap-1.5">
                        {addressSaving && <Loader2 className="w-4 h-4 animate-spin" />} Save Address
                      </Button>
                      <Button type="button" variant="outline" disabled={addressSaving} onClick={() => { setEditingAddress(false); setAddressPartsErrors({}); setAddressSaveError(""); }}>
                        Cancel
                      </Button>
                    </div>
                  </div>
                )}
                {addressSaveError && <FieldError msg={addressSaveError} />}
              </div>
            )}

            {/* Linked students — shown after member is found */}
            {foundMember && accessStage === "verified" && (
              <div className="p-4 rounded-xl bg-blue-50 border border-blue-200 space-y-3">
                <p className="text-xs font-bold text-blue-800 uppercase tracking-wide">
                  {linkedLoading ? "Loading students…" : linkedStudents.length > 0 ? "Students in Your Account" : "No Students Registered Yet"}
                </p>
                {linkedLoading && (
                  <div className="flex items-center gap-2 text-sm text-blue-700">
                    <Loader2 className="w-4 h-4 animate-spin" /> Fetching your students…
                  </div>
                )}
                {accessError && <p className="text-sm text-red-700" role="alert">{accessError}</p>}
                {!linkedLoading && linkedStudents.length > 0 && (
                  <>
                    <p className="text-sm text-blue-700">
                      We found {linkedStudents.length} student{linkedStudents.length > 1 ? "s" : ""} linked to your membership.
                      Select a student to register them for the {curricYear || "current"} curriculum year, or choose Add New Student.
                    </p>
                    <div className="space-y-2">
                      {linkedStudents.map(s => (
                        <button
                          key={s.id}
                          type="button"
                          onClick={() => { void selectLinkedStudent(s); setMembershipConfirmed(false); setMembershipError(""); }}
                          className={`w-full text-left p-3 rounded-lg border-2 transition-all flex items-center gap-3 ${
                            selectedExistingStudent?.id === s.id
                              ? "border-primary bg-primary/5"
                              : "border-blue-200 bg-white hover:border-blue-400"
                          }`}
                        >
                          <GraduationCap className={`w-5 h-5 shrink-0 ${selectedExistingStudent?.id === s.id ? "text-primary" : "text-blue-500"}`} />
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-semibold text-secondary">{s.name}</p>
                            <p className="text-xs text-muted-foreground">
                              {[s.grade ? `Grade: ${s.grade}` : null, s.curriculumYear ? `Year: ${s.curriculumYear}` : null].filter(Boolean).join(" · ")}
                            </p>
                          </div>
                          <span className={`text-xs font-semibold px-2 py-0.5 rounded-full shrink-0 ${
                            selectedExistingStudent?.id === s.id
                              ? "bg-primary text-white"
                              : "bg-blue-100 text-blue-700"
                          }`}>
                            {selectedExistingStudent?.id === s.id ? "Selected ✓" : "Select"}
                          </span>
                        </button>
                      ))}
                    </div>
                    {selectedExistingStudent && registrationLoading && (
                      <p className="flex items-center gap-2 text-sm text-blue-700"><Loader2 className="w-4 h-4 animate-spin" /> Loading current registration…</p>
                    )}
                    {registrationError && <p className="text-sm text-red-700" role="alert">{registrationError}</p>}
                    {selectedExistingStudent && !registrationLoading && !currentRegistration && !registrationError && (
                      <p className="text-sm text-blue-700">{selectedExistingStudent.name} is not yet registered for the {curricYear || "current"} curriculum year. Continue to register.</p>
                    )}
                    {currentRegistration && !registrationLoading && (
                      <CurrentRegistrationCard
                        summary={currentRegistration}
                        selectedAction={existingAction}
                        onSelectAction={action => { setExistingAction(action); setMemberChoiceError(""); setEditorError(""); }}
                        onChangeSelection={() => { setSelectedExistingStudent(null); setCurrentRegistration(null); releasePrefilledStudent(); setExistingAction(null); setRegistrationError(""); }}
                        readOnly={!adminMode}
                      />
                    )}
                    <div className="pt-1 border-t border-blue-200">
                      <button
                        type="button"
                        onClick={() => { releasePrefilledStudent(); setSelectedExistingStudent(null); setCurrentRegistration(null); setExistingAction(null); setRegistrationError(""); registrationSequence.current++; setErrors({}); }}
                        className={`text-sm font-medium flex items-center gap-1.5 transition-colors ${
                          prefillSource === null
                            ? "text-primary font-semibold"
                            : "text-blue-600 hover:text-primary"
                        }`}
                      >
                        <UserPlus className="w-4 h-4" />
                        Add New Student
                        {prefillSource === null && <span className="text-xs ml-1 bg-primary/10 text-primary px-1.5 py-0.5 rounded-full">Selected</span>}
                      </button>
                    </div>
                  </>
                )}
                {!linkedLoading && linkedStudents.length === 0 && (
                  <p className="text-sm text-blue-700">
                    Continue to add a new student. You'll enter the student's details on the next screen.
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {/* New member: collect contact info */}
        {isExistingMember === false && (
          <div className="p-4 rounded-xl bg-orange-50 border border-orange-200 space-y-3">
            <p className="text-xs font-bold text-orange-800 uppercase tracking-wide">New Member Registration</p>
            <p className="text-sm text-orange-700">
              Your temple membership is created together with your student's registration when you submit on the last page. Nothing is saved before then. A valid email address is required.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="First Name" required error={p1Errors.memberFirstName}>
                <input
                  value={memberFirstName}
                  onChange={e => { setMemberFirstName(e.target.value); setP1Errors(prev => ({ ...prev, memberFirstName: "" })); }}
                  onBlur={() => setP1Errors(prev => ({ ...prev, memberFirstName: validatePersonName(memberFirstName, "First name") }))}
                  placeholder="e.g. Anita"
                  autoComplete="given-name"
                  className={`${inputCls} ${p1Errors.memberFirstName ? "border-red-400" : ""}`}
                  aria-invalid={!!p1Errors.memberFirstName}
                  data-field-error={p1Errors.memberFirstName ? "true" : undefined}
                />
              </Field>
              <Field label="Last Name" required error={p1Errors.memberLastName}>
                <input
                  value={memberLastName}
                  onChange={e => { setMemberLastName(e.target.value); setP1Errors(prev => ({ ...prev, memberLastName: "" })); }}
                  onBlur={() => setP1Errors(prev => ({ ...prev, memberLastName: validatePersonName(memberLastName, "Last name") }))}
                  placeholder="e.g. Sharma"
                  autoComplete="family-name"
                  className={`${inputCls} ${p1Errors.memberLastName ? "border-red-400" : ""}`}
                  aria-invalid={!!p1Errors.memberLastName}
                  data-field-error={p1Errors.memberLastName ? "true" : undefined}
                />
              </Field>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Email Address" required error={p1Errors.memberEmail}>
                <input
                  type="email"
                  value={memberEmail}
                  readOnly={!adminMode}
                  onChange={e => { setMemberEmail(e.target.value); setP1Errors(prev => ({ ...prev, memberEmail: "" })); }}
                  onBlur={() => setP1Errors(prev => ({ ...prev, memberEmail: validateEmail(memberEmail) }))}
                  placeholder="your@email.com"
                  className={`${inputCls} ${!adminMode ? "bg-gray-100" : ""} ${p1Errors.memberEmail ? "border-red-400" : ""}`}
                  aria-invalid={!!p1Errors.memberEmail}
                  data-field-error={p1Errors.memberEmail ? "true" : undefined}
                />
              </Field>
              <Field label="Phone Number" required error={p1Errors.memberPhone}>
                <input
                  type="tel"
                  value={!adminMode ? formatMemberPhone(phoneVerified) : memberPhone}
                  readOnly={!adminMode}
                  onChange={e => { setMemberPhone(formatMemberPhone(e.target.value)); setP1Errors(prev => ({ ...prev, memberPhone: "" })); }}
                  onBlur={() => setP1Errors(prev => ({ ...prev, memberPhone: validatePhone(memberPhone) }))}
                  placeholder="(614) 555-0100"
                  maxLength={20}
                  className={`${inputCls} ${!adminMode ? "bg-gray-100" : ""} ${p1Errors.memberPhone ? "border-red-400" : ""}`}
                  aria-invalid={!!p1Errors.memberPhone}
                  data-field-error={p1Errors.memberPhone ? "true" : undefined}
                />
              </Field>
            </div>
            <Field label="Employer" required>
              <div data-field-error={p1Errors.memberEmployer ? "true" : undefined} tabIndex={p1Errors.memberEmployer ? -1 : undefined}>
                <EmployerSelect
                  value={memberEmployer}
                  otherValue={memberEmployerOther}
                  onChange={v => { setMemberEmployer(v); setP1Errors(prev => ({ ...prev, memberEmployer: "" })); }}
                  onOtherChange={v => { setMemberEmployerOther(v); setP1Errors(prev => ({ ...prev, memberEmployer: "" })); }}
                  error={p1Errors.memberEmployer}
                  cls={`${inputCls} ${p1Errors.memberEmployer ? "border-red-400" : ""}`}
                />
              </div>
            </Field>
            <div className="pt-2 border-t border-orange-200 space-y-2">
              <p className="text-xs font-bold text-orange-800 uppercase tracking-wide">Complete home address</p>
              <AddressFields
                value={addressParts}
                onChange={next => { setAddressParts(next); setAddressPartsErrors({}); setAddressConfirmed(false); }}
                errors={addressPartsErrors}
              />
            </div>
          </div>
        )}

        {/* ── Temple Membership ── */}
        {isExistingMember !== null && (
          <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 space-y-3">
            <div className="flex items-center gap-2">
              <BadgeDollarSign className="w-4 h-4 text-amber-700 shrink-0" />
              <p className="text-xs font-bold text-amber-800 uppercase tracking-wide">
                Annual Temple Membership — {templeYear()}
              </p>
            </div>

            {/* Existing member: active status + optional/required renewal */}
            {isExistingMember === true && foundMember && (
              <div className="space-y-2.5">

                {/* Active status badge */}
                {memberIsActive && (
                  <div className="flex items-center gap-2 text-sm rounded-lg px-3 py-2 bg-green-100 text-green-800 border border-green-200">
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                    <span>Membership is <strong>active</strong> — expires{" "}
                       <strong>{memberExpiry}</strong>.
                    </span>
                  </div>
                )}

                {/* Membership fee already paid — show informational badge */}
                {memberIsActive && foundMember?.memFeeStatus === "Paid" && (
                  <div className="flex items-center gap-2 text-sm rounded-lg px-3 py-2 bg-emerald-50 text-emerald-800 border border-emerald-200">
                    <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
                    <span>
                      Membership fee for <strong>{templeYear()}</strong> is already <strong>paid</strong>
                      {foundMember.memFeePaid > 0 ? ` ($${foundMember.memFeePaid.toFixed(2)})` : ""}.
                      No additional membership fee will be charged for this registration.
                    </span>
                  </div>
                )}

                {/* Membership fee recorded but not paid yet — registration can continue */}
                {memberIsActive && membershipPaymentPending && (
                  <div className="flex items-center gap-2 text-sm rounded-lg px-3 py-2 bg-amber-100 text-amber-900 border border-amber-300" data-testid="text-membership-payment-pending">
                    <Clock className="w-4 h-4 shrink-0" />
                    <span>
                      Membership fee for <strong>{templeYear()}</strong> is <strong>pending</strong>
                      {foundMember.memFeeDue - foundMember.memFeePaid > 0 ? ` ($${(foundMember.memFeeDue - foundMember.memFeePaid).toFixed(2)} due)` : ""}.
                      Please pay it at the Temple Administration Desk.
                    </span>
                  </div>
                )}

                {/* Optional advance renewal for next year — active members only */}
                {canRenewInAdvance && (
                  <label className={`flex items-start gap-3 cursor-pointer rounded-xl border-2 p-3 transition-colors select-none ${
                    advanceRenewal
                      ? "border-primary bg-primary/5"
                      : "border-border bg-white hover:border-primary/40"
                  }`}>
                    <input
                      type="checkbox"
                      checked={advanceRenewal}
                      onChange={e => setAdvanceRenewal(e.target.checked)}
                      className="mt-0.5 w-4 h-4 accent-primary shrink-0"
                    />
                    <div>
                      <p className="text-sm font-semibold text-secondary">
                        Optional: pay the {currentTempleYear + 1} membership fee (${membershipFee}) in advance
                      </p>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        Once paid, your membership is extended through December 31, {currentTempleYear + 1}. Leave unchecked to renew later.
                      </p>
                    </div>
                  </label>
                )}

                {/* Expired status + mandatory renew button */}
                {!memberIsActive && (
                  <div className="rounded-lg px-3 py-2.5 text-sm space-y-2.5 bg-red-50 text-red-700 border border-red-200">
                    <div className="flex items-center gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0" />
                      <span>Membership <strong>expired</strong>
                        {memberExpiry ? <> on <strong>{memberExpiry}</strong></> : ""}.
                        {" "}You must renew before registering a student.
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={handleRenewMember}
                      disabled={renewingMember}
                      className="w-full flex items-center justify-center gap-2 py-2 rounded-lg bg-red-600 text-white text-sm font-semibold hover:bg-red-700 disabled:opacity-50 transition-colors"
                    >
                      {renewingMember
                        ? <><Loader2 className="w-4 h-4 animate-spin" /> Renewing membership…</>
                        : <><RefreshCw className="w-4 h-4" /> Renew Membership — Required to Continue</>
                      }
                    </button>
                  </div>
                )}

              </div>
            )}

            {isExistingMember === true && membershipFee !== null && (foundMember?.membershipYear ?? 0) < PERMANENT_MEMBERSHIP_YEAR && (
              <p className="text-sm text-amber-800">
                Membership is <strong>${membershipFee}/year</strong> and always ends on <strong>December 31</strong>.
              </p>
            )}
            {isExistingMember === false && membershipFee === null && (
              <p className="text-sm text-red-700" role="alert">
                The annual membership fee has not been configured yet, so new memberships cannot be created online. Please contact the Temple administration.
              </p>
            )}

            {/* New members must explicitly acknowledge the annual fee. */}
            {isExistingMember === false && (
              <label
                className={`flex items-start gap-3 rounded-lg p-2 transition-colors ${membershipError ? "bg-red-50" : "bg-amber-50/50"}`}
                data-field-error={membershipError ? "true" : undefined}
                tabIndex={membershipError ? -1 : undefined}
              >
                <input
                  type="checkbox"
                  checked={membershipConfirmed}
                  aria-invalid={!!membershipError}
                  onChange={e => {
                    setMembershipConfirmed(e.target.checked);
                    setMembershipError(e.target.checked ? "" : "Please acknowledge the annual membership fee to continue.");
                  }}
                  className="mt-0.5 w-4 h-4 accent-primary shrink-0"
                />
                <span className="text-sm text-secondary leading-relaxed">
                  I agree to pay the <strong>${membershipFee} membership fee for {templeYear()}</strong> (valid through
                  December 31) and all course fees at the <strong>Temple Administration Desk</strong>.
                </span>
              </label>
            )}
            {membershipError && <FieldError msg={membershipError} />}
          </div>
        )}

        {/* Continue */}
        <div className="flex gap-3 justify-end pt-2">
          {onBack && (
            <Button type="button" variant="outline" onClick={onBack}>Back</Button>
          )}
          <Button
            type="button"
            onClick={handleAdvanceToForm}
            disabled={
              (isExistingMember === true && !foundMember) ||
              (isExistingMember === true && !adminMode && accessStage !== "verified") ||
              (isExistingMember === true && !(selectedExistingStudent && currentRegistration) && foundMember !== null && !memberIsActive) ||
              registrationLoading ||
              linkedLoading ||
              (!!accessError && accessStage === "verified") ||
              (!!registrationError && !currentRegistration) ||
              (selectedExistingStudent && currentRegistration !== null && !existingAction) ||
              addressSaving || renewingMember
              || advancingMember
            }
            className="gap-2 min-w-40"
          >
            {advancingMember ? <><Loader2 className="w-4 h-4 animate-spin" /> Checking…</> : existingAction ? <>Continue with selected action <ChevronRight className="w-4 h-4" /></> : <>Continue <ChevronRight className="w-4 h-4" /></>}
          </Button>
        </div>
      </div>
    );
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // PHASE 2: Full Registration Form
  // ─────────────────────────────────────────────────────────────────────────────
  return (
    <form onSubmit={handleSubmit} className="space-y-8" noValidate>

      {/* ── Registration closed banner (public mode only) ── */}
      {!adminMode && registrationOpen === false && (
        <div className="flex items-start gap-3 p-4 rounded-xl bg-red-50 border border-red-200">
          <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
          <div>
            <p className="text-sm font-semibold text-red-800">Registration is currently closed.</p>
            <p className="text-sm text-red-700 mt-0.5">Please contact the administration for assistance.</p>
          </div>
        </div>
      )}

      {/* ── Pre-fill banner ── */}
      {prefillSource && (
        <div className="flex items-start gap-3 p-3 rounded-xl bg-blue-50 border border-blue-200 text-sm">
          <RefreshCw className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
          <div>
            <span className="font-semibold text-blue-800">Registering {prefillSource.name} ({prefillSource.studentCode}).</span>
            <span className="text-blue-700"> Review the details below, then continue to course selection.</span>
          </div>
        </div>
      )}

      {/* Student details are locked once they pass the age and duplicate checks. */}
      <fieldset disabled={detailsConfirmed} className="space-y-8 min-w-0">
      {/* ── Section 1: Student Info ── */}
      <div>
        <SectionLabel icon={<GraduationCap className="w-4 h-4" />} title="Student Information" />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="First Name" required error={errors.firstName}>
            <input
              value={firstName}
              readOnly={!!selectedExistingStudent}
              onChange={e => setFirstName(e.target.value)}
              onBlur={() => blurField("firstName", firstName)}
              placeholder="e.g. Arjun"
              className={inputClsFor("firstName")}
              data-field-error={errors.firstName ? "true" : undefined}
            />
          </Field>
          <Field label="Last Name" required error={errors.lastName}>
            <input
              value={lastName}
              readOnly={!!selectedExistingStudent}
              onChange={e => setLastName(e.target.value)}
              onBlur={() => blurField("lastName", lastName)}
              placeholder="e.g. Sharma"
              className={inputClsFor("lastName")}
              data-field-error={errors.lastName ? "true" : undefined}
            />
          </Field>
          <Field label="Date of Birth" required error={errors.dob} hint={`at least ${courseMinimumAge} years old on ${formatIsoDate(ageReferenceDate)}`}>
            <input
              type="date"
              value={dob}
              min={dateMin}
              max={dateMax}
              readOnly={!!selectedExistingStudent}
              onChange={e => setDob(e.target.value)}
              onBlur={() => blurField("dob", dob)}
              className={inputClsFor("dob")}
              data-field-error={errors.dob ? "true" : undefined}
            />
          </Field>
          <Field label="School Grade" required error={errors.grade}>
            <select
              value={grade}
              onChange={e => setGrade(e.target.value)}
              onBlur={() => blurField("grade", grade)}
              className={`${selectCls} ${inputErr("grade")}`}
              data-field-error={errors.grade ? "true" : undefined}
            >
              <option value="">— Select grade —</option>
              {GRADES.map(g => <option key={g} value={g}>{g}</option>)}
            </select>
          </Field>
          <Field label="Curriculum Year" required error={errors.curricYear}
            hint="set by administration">
            <input
              type="text"
              value={curricYear}
              readOnly
              data-field-error={errors.curricYear ? "true" : undefined}
              className={`${inputCls} bg-gray-50 text-muted-foreground cursor-not-allowed`}
              title="Curriculum year is set by the administration in Settings and cannot be changed here."
            />
          </Field>
          <Field label="Session Start Date" hint="set by administration">
            <input
              type="text"
              value={sessionStartDate ? formatIsoDate(sessionStartDate) : "Not configured"}
              readOnly
              className={`${inputCls} bg-gray-50 text-muted-foreground cursor-not-allowed`}
            />
          </Field>
        </div>
      </div>

      {/* ── Section 2: Parents ── */}
      <div>
        <SectionLabel icon={<Users className="w-4 h-4" />} title="Parent / Guardian Information" />
        <div className="space-y-4">
          <fieldset
            className={`rounded-xl border-2 p-4 ${errors.primaryMemberRole ? "border-red-400 bg-red-50/40" : "border-amber-200 bg-amber-50/50"}`}
            data-field-error={errors.primaryMemberRole ? "true" : undefined}
            tabIndex={errors.primaryMemberRole ? -1 : undefined}
          >
            <legend className="px-1 text-sm font-semibold text-secondary">
              Primary Member <span className="text-red-500">*</span>
            </legend>
            <p className="text-xs text-muted-foreground mb-3">
              Which parent is the Temple member identified on the previous screen? Their member information is filled in automatically, and you can edit it for this registration.
            </p>
            <div className="flex flex-wrap gap-3">
              {(["mother", "father"] as const).map(role => (
                <label key={role} className={`flex items-center gap-2 rounded-lg border px-4 py-2 text-sm ${recordedPrimaryRole && recordedPrimaryRole !== role ? "opacity-50 cursor-not-allowed" : "cursor-pointer"} ${primaryMemberRole === role ? "border-primary bg-white text-primary font-semibold" : "border-border bg-white text-secondary"}`}>
                  <input type="radio" name="primary-member-role" value={role} checked={primaryMemberRole === role}
                    disabled={!!recordedPrimaryRole && recordedPrimaryRole !== role}
                    onChange={() => {
                      applyPrimaryMember(role, primaryMemberRole);
                      setPrimaryMemberRole(role);
                      setErrors(prev => ({ ...prev, primaryMemberRole: "" }));
                    }}
                    className="accent-primary" />
                  {role === "mother" ? "Mother" : "Father"}
                </label>
              ))}
            </div>
            {recordedPrimaryRole && (
              <p className="mt-2 text-xs text-muted-foreground">
                Your membership is recorded as the {recordedPrimaryRole === "mother" ? "Mother" : "Father"} on your other students.
                Contact the Gurukul Administration if this is incorrect.
              </p>
            )}
            <FieldError msg={errors.primaryMemberRole} />
          </fieldset>

          {/* Mother */}
          <div className="p-4 rounded-xl bg-pink-50 border border-pink-100 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-bold text-pink-700 uppercase tracking-wide">Mother</p>
              {primaryMemberRole && primaryMemberRole !== "mother" && (
                <span className="text-xs text-muted-foreground">Optional — enter manually if you'd like it on file</span>
              )}
              {primaryMemberRole === "mother" && primaryMember && (
                <span className="text-xs font-semibold rounded-full bg-green-100 border border-green-200 text-green-800 px-2.5 py-1">
                  Primary Member · {primaryMember.memberCode || (primaryMember.id ? `Member #${primaryMember.id}` : "New member")}
                </span>
              )}
            </div>
            <Field label="Full Name" required={primaryMemberRole === "mother"} error={errors.motherName}>
              <input
                value={registrationMother.name}
                onChange={e => setMotherName(e.target.value)}
                onBlur={() => blurField("motherName", registrationMother.name)}
                                placeholder="Mother's full name"
                className={inputClsFor("motherName")}
                data-field-error={errors.motherName ? "true" : undefined}
              />
            </Field>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Phone" required={primaryMemberRole === "mother"} error={errors.motherPhone}>
                <input
                  type="tel"
                  value={formatMemberPhone(registrationMother.phone)}
                  onChange={e => setMotherPhone(formatMemberPhone(e.target.value))}
                  onBlur={() => blurField("motherPhone", registrationMother.phone)}
                                    placeholder="(614) 555-0100"
                  maxLength={16}
                  className={inputClsFor("motherPhone")}
                  data-field-error={errors.motherPhone ? "true" : undefined}
                />
              </Field>
              <Field label="Email" required={primaryMemberRole === "mother"} error={errors.motherEmail}>
                <input
                  type="email"
                  value={registrationMother.email}
                  onChange={e => setMotherEmail(e.target.value)}
                  onBlur={() => blurField("motherEmail", registrationMother.email)}
                                    placeholder="mom@email.com"
                  className={inputClsFor("motherEmail")}
                  data-field-error={errors.motherEmail ? "true" : undefined}
                />
              </Field>
            </div>
            <Field
              label="Where do you work?"
              required={primaryMemberRole === "mother"}
              error={errors.motherEmployer || errors.motherEmployerOther}
            >
              {(
                <EmployerSelect
                  value={motherEmployer}
                  otherValue={motherEmployerOther}
                  onChange={v => { setMotherEmployer(v); setErrors(prev => ({ ...prev, motherEmployer: "" })); }}
                  onOtherChange={v => { setMotherEmployerOther(v); setErrors(prev => ({ ...prev, motherEmployerOther: "" })); }}
                  onBlur={() => blurField("motherEmployer", effectiveMotherEmployer)}
                  cls={`${selectCls} ${inputErr("motherEmployer")}`}
                />
              )}
            </Field>
          </div>

          {/* Father */}
          <div className="p-4 rounded-xl bg-blue-50 border border-blue-100 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-bold text-blue-700 uppercase tracking-wide">Father</p>
              {primaryMemberRole && primaryMemberRole !== "father" && (
                <span className="text-xs text-muted-foreground">Optional — enter manually if you'd like it on file</span>
              )}
              {primaryMemberRole === "father" && primaryMember && (
                <span className="text-xs font-semibold rounded-full bg-green-100 border border-green-200 text-green-800 px-2.5 py-1">
                  Primary Member · {primaryMember.memberCode || (primaryMember.id ? `Member #${primaryMember.id}` : "New member")}
                </span>
              )}
            </div>
            <Field label="Full Name" required={primaryMemberRole === "father"} error={errors.fatherName}>
              <input
                value={registrationFather.name}
                onChange={e => setFatherName(e.target.value)}
                onBlur={() => blurField("fatherName", registrationFather.name)}
                                placeholder="Father's full name"
                className={inputClsFor("fatherName")}
                data-field-error={errors.fatherName ? "true" : undefined}
              />
            </Field>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Phone" required={primaryMemberRole === "father"} error={errors.fatherPhone}>
                <input
                  type="tel"
                  value={formatMemberPhone(registrationFather.phone)}
                  onChange={e => setFatherPhone(formatMemberPhone(e.target.value))}
                  onBlur={() => blurField("fatherPhone", registrationFather.phone)}
                                    placeholder="(614) 555-0101"
                  maxLength={16}
                  className={inputClsFor("fatherPhone")}
                  data-field-error={errors.fatherPhone ? "true" : undefined}
                />
              </Field>
              <Field label="Email" required={primaryMemberRole === "father"} error={errors.fatherEmail}>
                <input
                  type="email"
                  value={registrationFather.email}
                  onChange={e => setFatherEmail(e.target.value)}
                  onBlur={() => blurField("fatherEmail", registrationFather.email)}
                                    placeholder="dad@email.com"
                  className={inputClsFor("fatherEmail")}
                  data-field-error={errors.fatherEmail ? "true" : undefined}
                />
              </Field>
            </div>
            <Field
              label="Where do you work?"
              required={primaryMemberRole === "father"}
              error={errors.fatherEmployer || errors.fatherEmployerOther}
            >
              {(
                <EmployerSelect
                  value={fatherEmployer}
                  otherValue={fatherEmployerOther}
                  onChange={v => { setFatherEmployer(v); setErrors(prev => ({ ...prev, fatherEmployer: "" })); }}
                  onOtherChange={v => { setFatherEmployerOther(v); setErrors(prev => ({ ...prev, fatherEmployerOther: "" })); }}
                  onBlur={() => blurField("fatherEmployer", effectiveFatherEmployer)}
                  cls={`${selectCls} ${inputErr("fatherEmployer")}`}
                />
              )}
            </Field>
          </div>

          {/* Address is confirmed in the member step, not overridden by an older student record. */}
          <div
            className="rounded-xl border border-green-200 bg-green-50 p-3"
            data-field-error={errors.address ? "true" : undefined}
            tabIndex={errors.address ? -1 : undefined}
          >
            {errors.address && <FieldError msg={errors.address} />}
            <p className="text-xs font-semibold text-green-800">Confirmed home address</p>
            <p className="text-sm text-secondary mt-1 whitespace-pre-wrap">{address}</p>
            <button type="button" onClick={() => setPhase("member-check")} className="text-xs text-primary underline mt-1">
              Change address in membership step
            </button>
          </div>

          {/* Volunteering — optional */}
          <div className="p-4 rounded-xl bg-amber-50 border border-amber-100 space-y-3">
            <p className="text-xs font-bold text-amber-800 uppercase tracking-wide">Volunteering</p>
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={volunteerParent}
                onChange={e => { setVolunteerParent(e.target.checked); if (!e.target.checked) { setVolunteerArea(""); setErrors(prev => ({ ...prev, volunteerArea: "" })); } }}
                className="mt-0.5 w-4 h-4 accent-primary"
              />
              <span className="text-sm text-secondary">
                Do either of the parents currently volunteer at the Bhartiya Hindu Temple?
              </span>
            </label>
            {volunteerParent && (
              <Field label="In what area?" required error={errors.volunteerArea}>
                <input
                  value={volunteerArea}
                  onChange={e => setVolunteerArea(e.target.value)}
                  onBlur={() => blurField("volunteerArea", volunteerArea)}
                  placeholder="e.g. Mahaprasadam, Puja, Garland, Parking, etc."
                  className={inputClsFor("volunteerArea")}
                  data-field-error={errors.volunteerArea ? "true" : undefined}
                />
              </Field>
            )}
          </div>
        </div>
      </div>

      </fieldset>

      {!detailsConfirmed && possibleDuplicate && (
        <div className="space-y-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800" role="alert" data-testid="status-possible-duplicate">
          <p className="flex gap-2"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />{possibleDuplicate}</p>
          {adminMode && (
            <Button type="button" variant="outline" size="sm" disabled={checkingDetails}
              onClick={() => { setDifferentStudent(studentIdentity); void continueToCourses(studentIdentity); }}>
              This is a different student: continue
            </Button>
          )}
        </div>
      )}
      {!detailsConfirmed ? (
        <div className="flex flex-wrap gap-3 justify-end pt-2">
          <Button type="button" variant="outline" onClick={() => setPhase("member-check")} disabled={checkingDetails}>
            Back
          </Button>
          <Button type="button" onClick={() => void continueToCourses()} disabled={checkingDetails} className="gap-2 min-w-48">
            {checkingDetails
              ? <><Loader2 className="w-4 h-4 animate-spin" /> Checking student…</>
              : <>Continue to Course Selection <ChevronRight className="w-4 h-4" /></>}
          </Button>
        </div>
      ) : (<>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-green-200 bg-green-50 px-4 py-3">
        <p className="text-sm text-green-900 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          Student details checked: age eligible and not yet registered for {curricYear}.
        </p>
        <Button type="button" variant="outline" size="sm" onClick={backToDetails} disabled={saving}>
          Edit student details
        </Button>
      </div>
      {matchedStudentNotice && (
        <p className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-900" role="status">{matchedStudentNotice}</p>
      )}

      {/* ── Section 3: Enrollments ── */}
      <div>
        <SectionLabel icon={<BookOpen className="w-4 h-4" />} title="Course Selection" />
        <p className="text-sm text-muted-foreground mb-4">
          Select one or more courses. Each course can be selected only once for this student and curriculum year.
        </p>

        <div className="space-y-3">
          {enrollments.map((enr, idx) => {
            const selectedCourse = meta?.courses.find(c => c.id === enr.courseId) ?? null;
            // A course already chosen in another row cannot be chosen again.
            const takenCourseIds = new Set(enrollments.filter(other => other.key !== enr.key && other.courseId).map(other => other.courseId));

            return (
              <div key={enr.key} className="p-4 rounded-xl border border-border bg-gray-50 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-secondary uppercase tracking-wide">
                    Course {idx + 1}
                  </span>
                  {enrollments.length > 1 && (
                    <button
                      type="button"
                      onClick={() => removeEnrollment(enr.key)}
                      className="text-red-400 hover:text-red-600 transition-colors"
                      aria-label={`Remove course ${idx + 1}`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <Field label="Course" required error={errors[`course-${enr.key}`]}>
                  <select
                    required
                    value={enr.courseId}
                    onChange={e => updateEnrollment(enr.key, { courseId: e.target.value ? Number(e.target.value) : "" })}
                    className={`${selectCls} ${errors[`course-${enr.key}`] ? "border-red-400" : ""}`}
                    aria-invalid={!!errors[`course-${enr.key}`]}
                    data-field-error={errors[`course-${enr.key}`] ? "true" : undefined}
                  >
                    <option value="">— Select a course —</option>
                    {meta?.courses.filter(c => !takenCourseIds.has(c.id)).map(c => (
                      // A course without a fee set in Course Management cannot be selected.
                      <option key={c.id} value={c.id} disabled={c.fee == null}>
                        {c.icon} {c.name} — {c.fee != null ? `$${c.fee.toFixed(2)}` : "fee not configured"}
                      </option>
                    ))}
                  </select>
                  {selectedCourse && (
                    <p className="mt-1.5 text-xs text-secondary font-medium" data-testid={`text-course-timing-${enr.key}`}>
                      🕐 Class timing: {courseTiming(selectedCourse)}
                      <span className="ml-1 font-normal text-muted-foreground">(same for all levels)</span>
                    </p>
                  )}
                  {selectedCourse && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Course registration fee:{" "}
                      <span className="font-semibold text-secondary">
                        {selectedCourse.fee != null ? `$${selectedCourse.fee.toFixed(2)}` : "not configured"}
                      </span>
                      <span className="ml-1.5">· Minimum age {minimumAgeForCourse(selectedCourse)} on the session start date</span>
                    </p>
                  )}
                </Field>

                {selectedCourse && (
                  <Field label="Level" required error={errors[`level-${enr.key}`]}>
                    <select
                      required
                      value={enr.levelId}
                      onChange={e => updateEnrollment(enr.key, { levelId: e.target.value ? Number(e.target.value) : "" })}
                      className={`${selectCls} ${errors[`level-${enr.key}`] ? "border-red-400" : ""}`}
                      aria-invalid={!!errors[`level-${enr.key}`]}
                      data-field-error={errors[`level-${enr.key}`] ? "true" : undefined}
                    >
                      <option value="">— Select level —</option>
                      {selectedCourse.levels.map(l => {
                        const levelLabel = `Level ${l.levelNumber}`;
                        const classLabel = l.className?.trim();
                        return (
                        <option key={l.id} value={l.id} disabled={l.full}>
                          {classLabel?.toLowerCase() === levelLabel.toLowerCase() ? levelLabel : `${levelLabel} — ${classLabel}`}{l.full ? " (full)" : ""}
                        </option>
                        );
                      })}
                    </select>
                  </Field>
                )}

              </div>
            );
          })}
          <TimingConflictNotice courses={enrollments.map(enr => meta?.courses.find(c => c.id === enr.courseId))} />
          {errors.enrollments && <FieldError msg={errors.enrollments} />}
          {errors.dob && <FieldError msg={errors.dob} />}

          {(meta?.courses.length ?? 0) > enrollments.length && (
            <button
              type="button"
              onClick={addEnrollment}
              className="w-full flex items-center justify-center gap-2 py-3 rounded-xl border-2 border-dashed border-primary/30 text-primary text-sm font-semibold hover:border-primary/60 hover:bg-primary/5 transition-colors"
            >
              <Plus className="w-4 h-4" /> Add Another Course
            </button>
          )}
        </div>
      </div>

      {/* ── Fee Summary ── */}
      {(enrollments.some(e => e.courseId && e.levelId) || membershipFeeYears.length > 0) && (() => {
        const courseLines = enrollments.filter(e => e.courseId && e.levelId).map((enr, idx) => {
          const course = meta?.courses.find(c => c.id === enr.courseId);
          return {
            key: `course-${enr.key}`,
            label: course ? `${course.icon} ${course.name} (${courseTiming(course)})` : `Course ${idx + 1}`,
            amount: course?.fee ?? 0,
          };
        });
        const membershipLines = membershipFeeYears.map(year => ({
          key: `membership-${year}`,
          label: `🏛️ Annual Membership (${year}${year > currentTempleYear ? " — paid in advance" : ""})`,
          amount: membershipFee ?? 0,
        }));
        const bagLines = studentIsNew && bagSuppliesFee
          ? [{ key: "bag-supplies", label: "🎒 Bag & Supplies Fee (new student, one-time)", amount: bagSuppliesFee }]
          : [];
        const total = [...courseLines, ...membershipLines, ...bagLines].reduce((sum, line) => sum + line.amount, 0);
        return (
          <div className="p-4 rounded-xl bg-indigo-50 border border-indigo-200 space-y-2">
            <div className="flex items-center gap-2 mb-2">
              <Receipt className="w-4 h-4 text-indigo-700" />
              <span className="text-sm font-bold text-indigo-900 uppercase tracking-wide">Fee Summary</span>
            </div>
            {courseLines.map(line => (
              <div key={line.key} className="flex justify-between items-center text-sm">
                <span className="text-secondary">{line.label} — Course Registration Fee</span>
                <span className="font-semibold text-secondary">${line.amount.toFixed(2)}</span>
              </div>
            ))}
            {bagLines.map(line => (
              <div key={line.key} className="flex justify-between items-center text-sm" data-testid="text-bag-supplies-fee">
                <span className="text-secondary">{line.label}</span>
                <span className="font-semibold text-secondary">${line.amount.toFixed(2)}</span>
              </div>
            ))}
            {membershipLines.map(line => (
              <div key={line.key} className="flex justify-between items-center text-sm border-t border-indigo-200 pt-2">
                <span className="text-secondary">{line.label}</span>
                <span className="font-semibold text-secondary">${line.amount.toFixed(2)}</span>
              </div>
            ))}
            {isExistingMember === true && memberIsActive && foundMember?.memFeeStatus === "Paid" && (
              <div className="flex justify-between items-center text-sm border-t border-indigo-200 pt-2">
                <span className="text-secondary flex items-center gap-1.5">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                  Annual Membership ({currentTempleYear})
                </span>
                <span className="font-semibold text-emerald-700">Already Paid ✓</span>
              </div>
            )}
            {isExistingMember === true && memberIsActive && membershipPaymentPending && (
              <div className="flex justify-between items-center text-sm border-t border-indigo-200 pt-2">
                <span className="text-secondary">Annual Membership ({currentTempleYear}) — already billed, not included below</span>
                <span className="font-semibold text-amber-700">Payment Pending</span>
              </div>
            )}
            <div className="flex justify-between items-center pt-2 border-t-2 border-indigo-300">
              <span className="text-base font-bold text-indigo-900">Total Due</span>
              <span className="text-xl font-bold text-indigo-900">${total.toFixed(2)}</span>
            </div>
            {/* Payment never blocks registration; how it can be paid depends on validation. */}
            <p className="text-xs text-indigo-900/80 pt-1">
              {memberValidated
                ? "No payment needed to submit. You can pay online or at the Temple Administration Desk afterwards."
                : "No payment needed to submit. Pay at the Temple Administration Desk."}
            </p>
          </div>
        );
      })()}

      {/* ── Gurukul Policies ── */}
      <div
        className="p-4 rounded-xl bg-gray-50 border border-border"
        data-field-error={errors.policyAgreed ? "true" : undefined}
        tabIndex={errors.policyAgreed ? -1 : undefined}
      >
        <div className="flex items-center gap-2 mb-3">
          <ShieldCheck className="w-4 h-4 text-primary" />
          <span className="text-sm font-bold text-secondary uppercase tracking-wide">BHT Gurukul Policies</span>
        </div>
        <label className="flex items-start gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={policyAgreed}
            aria-invalid={!!errors.policyAgreed}
            onChange={e => {
              setPolicyAgreed(e.target.checked);
              setErrors(prev => ({ ...prev, policyAgreed: e.target.checked ? "" : "Please read and agree to the Gurukul policies before submitting." }));
            }}
            className="mt-0.5 w-4 h-4 accent-primary"
          />
          <span className="text-sm text-secondary leading-relaxed">
            I have read and agree to the{" "}
            {/* Opens in a new tab so the details entered so far are kept. */}
            <a href={POLICIES_URL} target="_blank" rel="noopener noreferrer" className="font-semibold text-primary underline underline-offset-2">
              Bhartiya Hindu Temple Gurukul policies<span className="sr-only"> (opens in a new tab)</span>
            </a>,
            including attendance requirements, code of conduct, and fee payment terms. I understand that after
            submission, subjects cannot be added, removed, or replaced from this site; changes must be requested
            through the Gurukul Administration.
            <span className="text-red-500 ml-0.5">*</span>
          </span>
        </label>
        <FieldError msg={errors.policyAgreed} />
      </div>

      {/* ── Actions ── */}
      <div className="flex gap-3 justify-end pt-2">
        <Button
          type="button"
          variant="outline"
          onClick={backToDetails}
          disabled={saving}
        >
          Back
        </Button>
        {!adminMode && registrationOpen === false ? (
          <div className="flex items-center gap-2 text-sm text-red-700 bg-red-50 border border-red-200 rounded-xl px-4 py-2.5">
            <AlertCircle className="w-4 h-4 shrink-0" />
            Registration is currently closed.
          </div>
        ) : (
          <Button type="submit" disabled={saving || !policyAgreed || (!adminMode && registrationOpen === null)} className="min-w-36 gap-2">
            {saving
              ? <><Loader2 className="w-4 h-4 animate-spin" /> Registering…</>
              : submitLabel
            }
          </Button>
        )}
      </div>
      </>)}
    </form>
  );
}
