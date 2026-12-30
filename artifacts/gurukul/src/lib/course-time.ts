// Course timings are free text set in Course Management, e.g. "9:30 AM – 10:30 AM" or "Sundays 9 AM–1 PM".

type TimedCourse = { id: number; name: string; schedule?: string };

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function parseSchedule(text: string | undefined): { start: number; end: number; days: string[] } | null {
  const match = text?.match(/(\d{1,2})(?::(\d{2}))?\s*([ap])?\.?m?\.?\s*(?:-|–|—|to)\s*(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m/i);
  if (!match) return null;
  const minutes = (hour: string, minute: string | undefined, half: string) =>
    (Number(hour) % 12) * 60 + Number(minute ?? 0) + (half.toLowerCase() === "p" ? 720 : 0);
  const end = minutes(match[4], match[5], match[6]);
  let start = minutes(match[1], match[2], match[3] ?? match[6]);
  if (!match[3] && start >= end) start = minutes(match[1], match[2], "a"); // "9–1 PM" starts in the morning
  if (start >= end) return null;
  const words: string[] = (text ?? "").toLowerCase().match(/[a-z]+/g) ?? [];
  return { start, end, days: DAYS.filter(day => words.some(word => word.startsWith(day))) };
}

/** Pairs of courses whose class timings overlap. Timings that cannot be read are never reported. */
export function overlappingCourses<T extends TimedCourse>(courses: T[]): [T, T][] {
  const timed = courses.flatMap(course => {
    const time = parseSchedule(course.schedule);
    return time ? [{ course, time }] : [];
  });
  return timed.flatMap((first, index) => timed.slice(index + 1)
    .filter(second => first.course.id !== second.course.id &&
      first.time.start < second.time.end && second.time.start < first.time.end &&
      (!first.time.days.length || !second.time.days.length || first.time.days.some(day => second.time.days.includes(day))))
    .map(second => [first.course, second.course] as [T, T]));
}
