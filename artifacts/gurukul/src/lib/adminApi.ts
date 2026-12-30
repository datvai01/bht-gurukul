import type { QuestionType, SurveyAnswers, SurveyQuestion } from "./survey";
import { apiFetch, failureFrom, RequestError } from "@/lib/errors";
const BASE = "/api/admin";
const AUTH_KEY = "gurukul_admin_auth_v2";

// Fired when the server says nobody is signed in any more; AuthContext returns to the login page.
export const SESSION_ENDED_EVENT = "gurukul:session-ended";

function noteEndedSession(status: number, code: unknown) {
  if (status === 401 && code === "session-required" && localStorage.getItem(AUTH_KEY)) {
    window.dispatchEvent(new Event(SESSION_ENDED_EVENT));
  }
}

async function refused(res: Response): Promise<RequestError> {
  const error = await failureFrom(res);
  noteEndedSession(res.status, error.code);
  return error;
}

// The server identifies staff from their signed session cookie; nothing about the user is sent here.
async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body) headers["Content-Type"] = "application/json";

  const res = await apiFetch(`${BASE}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw await refused(res);
  return res.json();
}

export type CurrentRegistrationSummary = {
  id: number;
  studentCode: string;
  studentName: string;
  curriculumYear: string | null;
  registeredAt: string;
  dateSource: "recorded" | "first_enrollment";
  updatedAt: string;
  subjects: Array<{
    enrollmentId: number;
    courseId: number;
    courseName: string;
    courseLevelId: number;
    levelNumber: number;
    className: string;
    sectionId: number | null;
    sectionName: string | null;
    status: string;
  }>;
};

export type RegistrationBalance = {
  studentId: number;
  studentCode: string;
  memberId: number;
  curriculumYear: string;
  memberValidated: boolean;
  onlinePaymentEligible: boolean;
  items: Array<{
    kind: "course" | "membership";
    id: number;
    label: string;
    amountDue: number;
    amountPaid: number;
    balance: number;
    pendingReason: string | null;
  }>;
  total: number;
};

export type DuplicateStudentCheck = {
  // firstRegistration: no earlier registration or enrollment (a new student pays the Bag & Supplies fee)
  student: { studentCode: string; name: string; dob: string | null; grade: string | null; firstRegistration: boolean } | null;
  currentRegistration: CurrentRegistrationSummary | null;
  // Set when the same name and date of birth is on file under another member.
  possibleDuplicate: string | null;
};

export const adminApi = {
  teachers: {
    list:              () => request<unknown[]>("GET", "/teachers"),
    assistants:        () => request<{ id: number; name: string }[]>("GET", "/teachers/assistants"),
    create:            (data: unknown) => request("POST", "/teachers", data),
    update:            (id: number, data: unknown) => request("PUT", `/teachers/${id}`, data),
    resetPin:          (id: number) => request<{ pin: string }>("POST", `/teachers/${id}/reset-pin`),
    remove:            (id: number) => request("DELETE", `/teachers/${id}`),
    getCourseAssignments: (id: number) => request<number[]>("GET", `/teachers/${id}/course-assignments`),
    setCourseAssignments: (id: number, courseIds: number[]) => request("PUT", `/teachers/${id}/course-assignments`, { courseIds }),
  },
  students: {
    list:            () => request<unknown[]>("GET", "/students"),
    meta:            () => request<unknown>("GET", "/students/meta"),
    register: (data: {
      firstName: string; lastName: string;
      dob?: string; grade?: string;
      curriculumYear?: string; memberId?: number;
      // A new member, created together with the student (instead of memberId).
      newMember?: { firstName: string; lastName: string; email: string; phone: string; employer?: string };
      primaryMemberRole?: "mother" | "father"; memberContextToken?: string;
      motherName?: string; motherPhone?: string; motherEmail?: string; motherEmployer?: string;
      fatherName?: string; fatherPhone?: string; fatherEmail?: string; fatherEmployer?: string;
      address: string; volunteerParent?: boolean; volunteerArea?: string;
      registrationSource?: "public" | "admin";
      membershipFeeDecision?: string;
      advanceMembershipRenewal?: boolean;
      policyAccepted?: boolean;
      allowPossibleDuplicate?: boolean; // staff only
      studentCode?: string;
      enrollments: { courseLevelId: number; sectionId?: number | null }[];
    }) => request<{ success: boolean; studentCode: string; studentId: number; memberId: number; memberCode: string | null; isNewMember: boolean; balance: RegistrationBalance | null; confirmationEmail: string | null }>("POST", "/students", data),
    checkDuplicate: (data: { memberId: number; firstName: string; lastName: string; dob: string }) =>
      request<DuplicateStudentCheck>("POST", "/students/check-duplicate", data),
    paymentBalance: (studentCode: string, memberId: number) =>
      request<RegistrationBalance>("GET", `/students/${encodeURIComponent(studentCode)}/payment-balance?memberId=${memberId}`),
    chooseTempleDeskPayment: (studentCode: string, memberId: number) =>
      request<{ success: boolean; paymentStatus: string; balance: RegistrationBalance | null }>(
        "POST", `/students/${encodeURIComponent(studentCode)}/payment-choice`, { memberId, choice: "temple_desk" },
      ),
    update:        (code: string, data: unknown) => request("PATCH", `/students/${code}`, data),
    setSubjects:   (code: string, data: {
      subjects: { courseLevelId: number; sectionId: number | null }[];
      expectedEnrollments: { enrollmentId: number; courseLevelId: number; sectionId: number | null }[];
      reason: string;
    }) =>
      request<{ success: boolean }>("PATCH", `/students/${code}/subjects`, data),
    setStatus:     (code: string, isActive: boolean) => request("PATCH", `/students/${code}/status`, { isActive }),
    bulkSetStatus: (codes: string[], isActive: boolean) => request("PATCH", "/students/bulk/status", { codes, isActive }),
    assignSection: (enrollmentId: number, sectionId: number | null) =>
      request("PATCH", `/students/enrollments/${enrollmentId}/section`, { sectionId }),
    // Record payment of a one-time student fee (e.g. the Bag & Supplies fee).
    updateStudentFee: (feeId: number, data: {
      amountDue?: number; amountPaid?: number; paymentStatus?: "Paid" | "Pending" | "Overdue";
      paymentMethod?: string | null; receiptId?: string | null; paymentDate?: string | null;
    }) => request("PATCH", `/students/fees/${feeId}`, data),
    updatePayment: (enrollmentId: number, data: {
      amountDue?:     number;
      amountPaid?:    number;
      paymentStatus?: "Paid" | "Pending" | "Overdue";
      paymentMethod?: string | null;
      receiptId?:     string | null;
      paymentDate?:   string | null;
    }) => request("PATCH", `/students/payments/${enrollmentId}`, data),
    // Temple Desk received payment in full for the selected course and one-time fees.
    markPaid: (studentCode: string, data: {
      enrollmentIds: number[]; feeIds: number[];
      paymentMethod: "Cash" | "Check" | "Zelle"; receiptId?: string; paymentDate?: string;
    }) => request<{ success: boolean; amountReceived: number; receivedBy: string; receivedAt: string }>(
      "POST", `/students/${encodeURIComponent(studentCode)}/mark-paid`, data,
    ),
    currentRegistration: (studentCode: string, memberId: number) =>
      request<CurrentRegistrationSummary>(
        "GET",
        `/students/${encodeURIComponent(studentCode)}/current-registration?memberId=${memberId}`,
      ),
    updateCurrentRegistration: (
      studentCode: string,
      memberId: number,
      data: {
        mode: "add" | "change";
        subjects: { courseLevelId: number; sectionId: number | null }[];
        expectedEnrollments: { enrollmentId: number; courseLevelId: number; sectionId: number | null }[];
      },
    ) => request<CurrentRegistrationSummary>(
      "PATCH",
      `/students/${encodeURIComponent(studentCode)}/current-registration?memberId=${memberId}`,
      { ...data, memberId },
    ),
  },
  members: {
    existingEmailHint: (data: { phone: string; identifier?: string }) =>
      request<{ maskedEmail: string }>("POST", "/members/existing-email-hint", data),
    requestEmailVerification: (data: { phone: string; email?: string; identifier?: string; memberType: "existing" | "new" }) =>
      request<{ success: true; maskedEmail: string }>("POST", "/members/email-verification/request", data),
    verifyEmailCode: (data: { phone: string; email?: string; identifier?: string; code: string; memberType: "existing" | "new" }) =>
      request<{ success: true; memberExists: boolean }>("POST", "/members/email-verification/verify", data),
    lookup: (phone: string, email?: string) => request<{ id: number; memberCode: string | null; memberContextToken: string; name: string | null; email: string | null; phone: string | null; employer: string | null; address: string | null; membershipYear: number | null; createdAt: string; validationStatus: string | null; membershipFee: number | null; memFeeStatus: string | null; memFeePaid: number; memFeeDue: number }>("POST", "/members/lookup", email ? { phone, email } : { phone }),
    list: (params?: Record<string, string>) => {
      const qs = params ? "?" + new URLSearchParams(params).toString() : "";
      return request<{
        data: Array<{ id: number; name: string | null; email: string | null; phone: string | null; isExistingMember: boolean; policyAgreed: boolean; membershipYear: number | null; createdAt: string; studentCount: number; isActive: boolean; expiringSoon: boolean; employer: string | null; memFeeStatus: string | null; memFeePaid: number; memFeeDue: number }>;
        total: number; page: number; limit: number;
        stats: { totalMembers: number; activeCount: number; expiredCount: number; withStudents: number; withoutStudents: number; addedThisMonth: number };
      }>("GET", `/members${qs}`);
    },
    getById: (id: number) => request<{
      id: number; name: string | null; email: string | null; phone: string | null;
      isExistingMember: boolean; policyAgreed: boolean; membershipYear: number | null; createdAt: string;
      address: string | null;
      validationStatus: string; validationDate: string | null;
      validatedByAdminName: string | null; idCardTypeSeen: string | null;
      idCardNumberLast4: string | null; idCardIssuingAuthority: string | null; validationNotes: string | null;
      memFeeStatus: string | null; memFeePaid: number; memFeeDue: number;
      students: Array<{ id: number; studentCode: string; name: string; dob: string | null; grade: string | null; isActive: boolean }>;
    }>("GET", `/members/${id}`),
    studentsByMember: (memberId: number) => request<Array<{
      id: number; studentCode: string; name: string;
      dob: string | null; grade: string | null; curriculumYear: string | null;
      motherName: string | null; motherPhone: string | null; motherEmail: string | null; motherEmployer: string | null;
      fatherName: string | null; fatherPhone: string | null; fatherEmail: string | null; fatherEmployer: string | null;
      address: string | null; volunteerParent: boolean | null; volunteerArea: string | null;
    }>>("GET", `/members/${memberId}/students`),
    create: (data: MemberFormInput) => request<{ id: number; memberCode: string | null }>("POST", "/members", data),
    fullUpdate: (id: number, data: MemberFormInput) => request("PUT", `/members/${id}`, data),
    patch: (id: number, data: unknown) => request("PATCH", `/members/${id}`, data),
    renew: (id: number, paymentData?: {
      amountDue?:    number;
      amountPaid?:   number;
      paymentStatus?: "Paid" | "Pending" | "Overdue";
      paymentMethod?: string;
      receiptId?:     string;
      paymentDate?:   string;
      notes?:         string;
    }) => request<{ id: number; createdAt: string; membershipYear: number | null }>("PATCH", `/members/${id}/renew`, paymentData ?? {}),
    getMembershipPayment: (id: number) => request<{
      id: number; memberId: number; membershipYear: number;
      amountDue: string; amountPaid: string;
      paymentStatus: "Paid" | "Pending" | "Overdue";
      paymentMethod: string | null; receiptId: string | null;
      paymentDate: string | null; notes: string | null;
      cashAmount: string | null; checkAmount: string | null; creditAmount: string | null;
    } | null>("GET", `/members/${id}/membership-payment`),
    upsertMembershipPayment: (id: number, data: {
      membershipYear?: number;
      amountDue?:      number;
      amountPaid?:     number;
      paymentStatus?:  "Paid" | "Pending" | "Overdue";
      paymentMethod?:  string | null;
      receiptId?:      string | null;
      paymentDate?:    string | null;
      notes?:          string | null;
      cashAmount?:     number | null;
      checkAmount?:    number | null;
      creditAmount?:   number | null;
    }) => request("POST", `/members/${id}/membership-payment`, data),
    validate: (id: number, data: {
      idCardTypeSeen: string;
      idCardNumberLast4?: string;
      idCardIssuingAuthority?: string;
      validationNotes?: string;
    }) => request("PATCH", `/members/${id}/validate`, data),
  },
  inventory: {
    list:       () => request<unknown[]>("GET", "/inventory"),
    create:     (data: unknown) => request("POST", "/inventory", data),
    update:     (id: number, data: unknown) => request("PUT", `/inventory/${id}`, data),
    replenish:  (id: number, quantity: number) => request("PATCH", `/inventory/${id}/replenish`, { quantity }),
    remove:     (id: number) => request("DELETE", `/inventory/${id}`),
  },
  announcements: {
    list:   () => request<unknown[]>("GET", "/announcements"),
    create: (data: unknown) => request("POST", "/announcements", data),
    update: (id: number, data: unknown) => request("PUT", `/announcements/${id}`, data),
    toggle: (id: number) => request("PATCH", `/announcements/${id}/toggle`),
    remove: (id: number) => request("DELETE", `/announcements/${id}`),
  },
  events: {
    list:   () => request<unknown[]>("GET", "/events"),
    create: (data: unknown) => request("POST", "/events", data),
    update: (id: number, data: unknown) => request("PUT", `/events/${id}`, data),
    remove: (id: number) => request("DELETE", `/events/${id}`),
  },
  courses: {
    list:            (includeArchived = false) => request<unknown[]>("GET", `/courses${includeArchived ? "?includeArchived=true" : ""}`),
    create:          (data: unknown) => request("POST", "/courses", data),
    update:          (id: number, data: unknown) => request("PUT", `/courses/${id}`, data),
    archive:         (id: number) => request("PATCH", `/courses/${id}/archive`),
    remove:          (id: number) => request("DELETE", `/courses/${id}`),
    addLevel:        (courseId: number, data: unknown) => request("POST", `/courses/${courseId}/levels`, data),
    updateLevel:     (levelId: number, data: unknown) => request("PUT", `/courses/levels/${levelId}`, data),
    deleteLevel:     (levelId: number) => request("DELETE", `/courses/levels/${levelId}`),
    levelStudents:   (levelId: number, sectionId?: number | null) => request<unknown[]>("GET", `/courses/levels/${levelId}/students${sectionId ? `?sectionId=${sectionId}` : ""}`),
    levelSections:   (levelId: number) => request<unknown[]>("GET", `/courses/levels/${levelId}/sections`),
    addSection:      (levelId: number, data: unknown) => request("POST", `/courses/levels/${levelId}/sections`, data),
    updateSection:   (sectionId: number, data: unknown) => request("PUT", `/courses/sections/${sectionId}`, data),
    deleteSection:   (sectionId: number) => request("DELETE", `/courses/sections/${sectionId}`),
    assignSection:   (sectionId: number, data: unknown) => request("POST", `/courses/sections/${sectionId}/assign`, data),
    unassignSection: (sectionId: number, teacherId: number) => request("DELETE", `/courses/sections/${sectionId}/unassign/${teacherId}`),
    // For attendance dropdown — all levels with course name
    levels:          () => request<unknown[]>("GET", "/attendance/levels"),
  },
  attendance: {
    get:     (levelId: number, date: string) => request<unknown[]>("GET", `/attendance?levelId=${levelId}&date=${encodeURIComponent(date)}`),
    history: (levelId: number) => request<unknown[]>("GET", `/attendance/history?levelId=${levelId}`),
    summary: () => request<{ date: string; total: number; present: number; pct: number }[]>("GET", "/attendance/summary"),
    save:    (data: unknown) => request("POST", "/attendance", data),
  },
  testimonials: {
    list:   () => request<unknown[]>("GET", "/testimonials"),
    create: (data: unknown) => request<{ id: number }>("POST", "/testimonials", data),
    update: (id: number, data: unknown) => request("PUT", `/testimonials/${id}`, data),
    remove: (id: number) => request("DELETE", `/testimonials/${id}`),
  },
  notifications: {
    list:         () => request<unknown[]>("GET", "/notifications"),
    create:       (data: unknown) => request("POST", "/notifications", data),
    updateStatus: (id: number, status: string) => request("PATCH", `/notifications/${id}/status`, { status }),
  },
  weeklyUpdates: {
    list:       () => request<unknown[]>("GET", "/weekly-updates"),
    formMeta:   () => request<unknown>("GET", "/weekly-updates/form-meta"),
    create:     (data: unknown) => request("POST", "/weekly-updates", data),
    update:     (id: number, data: unknown) => request("PUT", `/weekly-updates/${id}`, data),
    publish:    (id: number) => request("PATCH", `/weekly-updates/${id}/publish`, {}),
    remove:     (id: number) => request("DELETE", `/weekly-updates/${id}`),
  },
  teacherNotes: {
    list:   () => request<unknown[]>("GET", "/teacher-notes"),
    create: (data: { content: string; date: string; color: string }) => request("POST", "/teacher-notes", data),
    update: (id: number, data: { content?: string; color?: string }) => request("PUT", `/teacher-notes/${id}`, data),
    remove: (id: number) => request("DELETE", `/teacher-notes/${id}`),
  },
  adminUsers: {
    list:             () => request<unknown[]>("GET", "/admin-users"),
    create:           (data: unknown) => request<unknown>("POST", "/admin-users", data),
    update:           (id: number, data: unknown) => request("PUT", `/admin-users/${id}`, data),
    resetPin:         (id: number, data?: unknown) => request("PATCH", `/admin-users/${id}/reset-pin`, data ?? {}),
    setStatus:        (id: number, status: string) => request("PATCH", `/admin-users/${id}/status`, { status }),
    remove:           (id: number) => request("DELETE", `/admin-users/${id}`),
    changeSuperAdminPassword: (currentPassword: string, newPassword: string) =>
      request("POST", "/admin-users/super-admin/change-password", { currentPassword, newPassword }),
  },
  settings: {
    getAll:  () => request<Record<string, string>>("GET", "/settings"),
    saveAll: (settings: Record<string, string>) => request("PUT", "/settings", { settings }),
    addCurriculumYear: (kind: "active" | "registration", year: string) =>
      request<{ success: boolean; list: string[] }>("POST", "/settings/add-year", { kind, year }),
  },
  audit: {
    list: (params?: Record<string, string>) => {
      const qs = params ? "?" + new URLSearchParams(params).toString() : "";
      return request<{
        data: Array<{
          id: number; adminName: string; userRole: string | null;
          moduleName: string; actionType: string;
          entityName: string; entityId: string | null;
          previousValue: string | null; newValue: string | null;
          curriculumYear: string | null;
          ipAddress: string | null; userAgent: string | null; createdAt: string;
        }>;
        total: number; page: number; limit: number; retentionDays: number;
      }>("GET", `/audit${qs}`);
    },
    users:    () => request<string[]>("GET", "/audit/users"),
    activity: () => request<{
      modules: string[];
      days: Array<Record<string, string | number>>;
    }>("GET", "/audit/activity"),
    purge: () => request<{ success: boolean; deleted: number; retentionDays: number }>("POST", "/audit/purge"),
    exportFile: async (params: Record<string, string>): Promise<Blob> => {
      const res = await apiFetch(`${BASE}/audit/export?${new URLSearchParams(params)}`);
      if (!res.ok) throw await refused(res);
      return res.blob();
    },
  },
  dashboard: {
    // Dashboard cards for one curriculum year (defaults to the registration year).
    summary: (year?: string) => request<{
      year: string; years: string[]; totalEnrollments: number; activeTeachers: number; pendingPayments: number;
    }>("GET", `/dashboard/summary${year ? `?year=${encodeURIComponent(year)}` : ""}`),
    stats: () => request<{
      enrollmentTrend: { month: string; label: string; count: number }[];
      paymentMonthly:  { month: string; label: string; gurukul: number; membership: number }[];
      curriculumYear?: string;
    }>("GET", "/dashboard/stats"),
  },
  tasks: {
    list:         () => request<unknown[]>("GET", "/tasks"),
    create:       (data: unknown) => request<unknown>("POST", "/tasks", data),
    update:       (id: number, data: unknown) => request<unknown>("PUT", `/tasks/${id}`, data),
    setStatus:    (id: number, status: string) => request<unknown>("PATCH", `/tasks/${id}/status`, { status }),
    remove:       (id: number) => request("DELETE", `/tasks/${id}`),
  },
  messaging: {
    recipients: (params: { course?: string; curricYear?: string; employer?: string }) => {
      const qs = new URLSearchParams();
      if (params.course)     qs.set("course",     params.course);
      if (params.curricYear) qs.set("curricYear",  params.curricYear);
      if (params.employer)   qs.set("employer",    params.employer);
      return request<unknown[]>("GET", `/messaging/recipients?${qs}`);
    },
    employers:     () => request<string[]>("GET", "/messaging/employers"),
    send:          (data: unknown) => request("POST", "/messaging/send", data),
    messages:      () => request<unknown[]>("GET", "/messaging/messages"),
    teacherInbox:  () => request<unknown[]>("GET", "/messaging/teacher-inbox"),
    inbox:         () => request<unknown[]>("GET", "/messaging/inbox"),
    markRead:      (id: number) => request("PATCH", `/messaging/inbox/${id}/read`, {}),
    deleteMessage: (id: number) => request("DELETE", `/messaging/inbox/${id}`),
    deleteLog:     (id: number) => request("DELETE", `/messaging/messages/${id}`),
    dailyStats:    () => request<{ sentToday: number; limit: number; totalMessages: number; totalLimit: number }>("GET", "/messaging/daily-stats"),
  },
  // "Send Email" from Student and Member Management. Addresses are resolved on the server from ids.
  bulkEmail: {
    recipients: (source: BulkEmailSource, ids: number[]) =>
      request<BulkEmailRecipients>("POST", "/bulk-email/recipients", { source, ids }),
    preview: (subject: string, html: string) =>
      request<{ subject: string; html: string; text: string }>("POST", "/bulk-email/preview", { subject, html }),
    send: (data: { source: BulkEmailSource; ids: number[]; subject: string; html: string; requestId: string }) =>
      request<BulkEmailStatus>("POST", "/bulk-email/send", data),
    status: (id: number) => request<BulkEmailStatus>("GET", `/bulk-email/${id}`),
    retry: (id: number) => request<BulkEmailStatus>("POST", `/bulk-email/${id}/retry`, {}),
  },
  // Campaigns: interest surveys emailed to members (admins only).
  campaigns: {
    list: () => request<{ campaigns: CampaignRow[]; testMode: boolean }>("GET", "/campaigns"),
    members: () => request<CampaignMember[]>("GET", "/campaigns/members"),
    get: (id: number) => request<CampaignDetail>("GET", `/campaigns/${id}`),
    create: (data: CampaignInput) => request<{ id: number }>("POST", "/campaigns", data),
    update: (id: number, data: CampaignInput) => request<{ id: number }>("PUT", `/campaigns/${id}`, data),
    remove: (id: number) => request("DELETE", `/campaigns/${id}`),
    duplicate: (id: number) => request<{ id: number }>("POST", `/campaigns/${id}/duplicate`, {}),
    previewEmail: (data: Pick<CampaignInput, "emailSubject" | "emailHtml" | "endDate">) =>
      request<{ subject: string; html: string }>("POST", "/campaigns/preview-email", data),
    launchCheck: (id: number) => request<CampaignLaunchCheck>("GET", `/campaigns/${id}/launch`),
    launch: (id: number, when: "now" | "schedule") => request<{ status: string; invited?: number }>("POST", `/campaigns/${id}/launch`, { when }),
    unschedule: (id: number) => request("POST", `/campaigns/${id}/unschedule`, {}),
    remind: (id: number) => request<{ count: number }>("POST", `/campaigns/${id}/remind`, {}),
    retry: (id: number) => request<{ count: number }>("POST", `/campaigns/${id}/retry`, {}),
    extend: (id: number, endDate: string) => request("POST", `/campaigns/${id}/extend`, { endDate }),
    close: (id: number) => request("POST", `/campaigns/${id}/close`, {}),
    results: (id: number) => request<CampaignResultsData>("GET", `/campaigns/${id}/results`),
    exportFile: async (id: number): Promise<Blob> => {
      const res = await apiFetch(`${BASE}/campaigns/${id}/export`);
      if (!res.ok) throw await refused(res);
      return res.blob();
    },
  },
  // Settings → Email (super admin only). The SMTP password is write-only.
  emailSettings: {
    get: () => request<EmailSettingsView>("GET", "/email-settings"),
    update: (data: EmailSettingsInput) => request<EmailSettingsView>("PUT", "/email-settings", data),
    test: (to?: string) =>
      request<{ ok: boolean; to: string; route: string; note?: string }>("POST", "/email-settings/test", to ? { to } : {}),
  },
  // Settings → Payments: membership types, their fees, and what new members pay.
  membershipFees: {
    get:    () => request<MembershipFeeSettings>("GET", "/membership-tiers"),
    add:    (data: MembershipTypeInput) => request<MembershipFeeSettings>("POST", "/membership-tiers", data),
    update: (id: number, data: MembershipTypeInput) => request<MembershipFeeSettings>("PUT", `/membership-tiers/${id}`, data),
    remove: (id: number) => request<MembershipFeeSettings>("DELETE", `/membership-tiers/${id}`),
    setRegistration: (data: { tierId: number } | { tierId: null; fixedFee: number }) =>
      request<MembershipFeeSettings>("PUT", "/membership-tiers/registration", data),
  },
  // Members and students together: linked delete, and bulk update from an Excel file.
  records: {
    previewDelete: (data: DeletionRequest) => request<DeletionPlan>("POST", "/records/delete-preview", data),
    delete: (data: DeletionRequest & { confirmation: string }) =>
      request<{ success: boolean; deletedMembers: number; deletedStudents: number }>("POST", "/records/delete", data),
    bulkGuide: () => request<BulkGuide>("GET", "/records/bulk/guide"),
    bulkFile: async (data: { memberIds?: number[]; blank?: boolean }): Promise<Blob> => {
      const res = await apiFetch(`${BASE}/records/bulk/file`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
      });
      if (!res.ok) throw await refused(res);
      return res.blob();
    },
    bulkPreview: (file: File) => uploadWorkbook<BulkPreview>("/records/bulk/preview", file),
    bulkApply: (file: File, digest: string) =>
      uploadWorkbook<{ success: boolean; summary: BulkPreview["summary"] }>(`/records/bulk/apply?digest=${digest}`, file),
  },
};

async function uploadWorkbook<T>(path: string, file: File): Promise<T> {
  const res = await apiFetch(`${BASE}${path}`, {
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: file,
  });
  if (!res.ok) throw await refused(res);
  return res.json() as Promise<T>;
}

export type MemberFormInput = {
  firstName?: string; lastName?: string; email?: string; phone?: string; employer?: string | null;
  tierId?: number | null; membershipYear?: number | null; membershipStartDate?: string | null;
  addressLine1?: string | null; addressLine2?: string | null; city?: string | null; state?: string | null; postalCode?: string | null;
  spouseFirstName?: string | null; spouseLastName?: string | null; spouseEmail?: string | null; spousePhone?: string | null;
  pledgeAmount?: string | null; bylawsAffirmed?: boolean | null; affirmationSignature?: string | null; affirmationDate?: string | null;
  isExistingMember?: boolean; policyAgreed?: boolean;
};

export type MembershipTypeInput = {
  name: string; category: "annual" | "lifetime"; fee: number | null; payableWithinYears: number | null; isActive: boolean;
};
export type MembershipType = MembershipTypeInput & { id: number; sortOrder: number; memberCount: number };
export type MembershipFeeSettings = {
  tiers: MembershipType[];
  registrationTierId: number | null;
  fixedFee: number | null;
  registrationFee: number | null;
};

export type DeletionRequest = { memberIds?: number[]; studentCodes?: string[]; deleteLinkedMembers?: boolean };
export type DeletionPlan = {
  members: { id: number; memberCode: string | null; name: string; permanent: boolean }[];
  students: { id: number; studentCode: string; name: string; memberId: number | null }[];
  keptMembers: { id: number; name: string; otherStudents: number }[];
  recordedPayments: number;
  confirmation: string;
};

type BulkColumn = { header: string; required: boolean; guide: string; example: string };
export type BulkGuide = { rules: string[]; clearWord: string; members: BulkColumn[]; students: BulkColumn[] };
type BulkCounts = { add: number; update: number; none: number; error: number };
export type BulkPreview = {
  summary: { members: BulkCounts; students: BulkCounts };
  rows: {
    sheet: "Members" | "Students"; row: number; label: string; action: "add" | "update" | "none" | "error";
    changes: { field: string; from: string; to: string }[]; errors: string[]; warnings: string[];
  }[];
  notes: string[];
  digest: string;
};

export type EmailSettingsInput = {
  enabled: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  smtpPassword?: string; // blank keeps the saved password
  fromEmail: string;
  fromName: string;
};

export type EmailSettingsView = Omit<EmailSettingsInput, "smtpPassword"> & {
  passwordSet: boolean;
  updatedAt: string | null;
  updatedByName: string | null;
  problem: string | null;
  activeRoute: string;
  superAdminCodeEmail: string;
};

export type BulkEmailSource = "students" | "members";

export type BulkEmailRecipients = {
  selectedCount: number;
  recipientCount: number;
  duplicateCount: number;
  missingCount: number;
  notFoundCount: number;
  recipients: { email: string; names: string[] }[];
  missing: { id: number; name: string }[];
};

export type BulkEmailStatus = {
  id: number;
  source: BulkEmailSource;
  subject: string;
  status: "sending" | "sent" | "partial" | "failed";
  sentByName: string;
  createdAt: string;
  completedAt: string | null;
  selectedCount: number;
  recipientCount: number;
  duplicateCount: number;
  missingCount: number;
  skippedCount: number;
  sentCount: number;
  failedCount: number;
  pendingCount: number;
  failures: { email: string; names: string; error: string }[];
};

export type CampaignStatus = "draft" | "scheduled" | "active" | "completed";
export type CampaignRow = {
  id: number; name: string; status: CampaignStatus; startDate: string | null; endDate: string | null;
  invited: number; responded: number;
};
export type CampaignMember = { id: number; name: string; memberCode: string | null; email: string | null };
export type CampaignInput = {
  name: string; description: string; startDate: string; endDate: string;
  emailSubject: string; emailHtml: string; audience: "all" | "selected"; memberIds: number[];
  questions: Omit<SurveyQuestion, "id">[];
};
export type CampaignDetail = Omit<CampaignInput, "startDate" | "endDate" | "questions"> & {
  id: number; status: CampaignStatus; startDate: string | null; endDate: string | null; questions: SurveyQuestion[];
};
export type CampaignLaunchCheck = {
  problem: string | null; recipients: number; missing: string[]; canSchedule: boolean;
  startDate: string | null; endDate: string | null; testMode: boolean;
};
export type CampaignQuestionResult = {
  id: number; text: string; type: QuestionType; answered: number;
  counts: { label: string; count: number; percent: number }[];
  average: number | null; total: number | null; answers: { member: string; text: string }[];
};
export type CampaignResultsData = {
  campaign: {
    id: number; name: string; description: string; status: CampaignStatus;
    startDate: string | null; endDate: string | null; closedAt: string | null; lastReminderAt: string | null;
  };
  testMode: boolean; invited: number; responded: number; pending: number; responsePercent: number;
  emailsWaiting: number; emailsFailed: number;
  questions: CampaignQuestionResult[];
  trend: { date: string; responses: number; total: number }[];
  responses: { id: number; name: string; email: string; respondedAt: string; updatedAt: string; answers: SurveyAnswers }[];
  // `link` is only sent on a test system, where no email arrives.
  notResponded: { id: number; name: string; email: string; emailStatus: "pending" | "sending" | "sent" | "failed"; emailError: string | null; link?: string }[];
};
