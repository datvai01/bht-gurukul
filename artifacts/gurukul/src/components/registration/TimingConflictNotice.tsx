import { AlertCircle } from "lucide-react";
import { overlappingCourses } from "@/lib/course-time";

type TimedCourse = { id: number; name: string; schedule?: string };

/** Warns, without blocking, when chosen courses meet at the same time. */
export function TimingConflictNotice({ courses }: { courses: (TimedCourse | null | undefined)[] }) {
  const pairs = overlappingCourses(courses.filter((course): course is TimedCourse => Boolean(course)));
  if (!pairs.length) return null;
  return (
    <div className="flex gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900" role="status" data-testid="status-timing-conflict">
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
      <div>
        <p className="font-semibold">These courses meet at the same time</p>
        {pairs.map(([first, second]) => (
          <p key={`${first.id}-${second.id}`}>{first.name} ({first.schedule}) and {second.name} ({second.schedule})</p>
        ))}
        <p className="mt-1">You can still continue, but the student can attend only one class at a time.</p>
      </div>
    </div>
  );
}
