import { Switch, Route, Router as WouterRouter, useLocation } from "wouter";
import { QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";

import { Navbar } from "@/components/layout/Navbar";
import { Footer } from "@/components/layout/Footer";
import { NaradJi } from "@/components/NaradJi";

import Home from "@/pages/Home";
import About from "@/pages/About";
import Courses from "@/pages/Courses";
import Announcements from "@/pages/Announcements";
import Calendar from "@/pages/Calendar";
import ParentsPortal from "@/pages/ParentsPortal";
import Contact from "@/pages/Contact";
import Register from "@/pages/Register";
import Policies from "@/pages/Policies";
import { PageErrorBoundary } from "@/components/PageErrorBoundary";
import NotFound from "@/pages/not-found";
import StudentsCorner from "@/pages/StudentsCorner";
import AdminApp from "@/admin/AdminApp";
import { toast } from "sonner";

const queryClient = new QueryClient({
  // Without this a list that failed to load looks like an empty one.
  queryCache: new QueryCache({
    onError: () => toast.error("Some information on this page could not be loaded. Check your internet connection and refresh the page.", { id: "load-error", duration: 9000 }),
  }),
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
      retry: 1,
    },
  },
});

function PublicLayout({ children }: { children: React.ReactNode }) {
  const [location] = useLocation();
  // Student's Corner has its own built-in Narad Ji assistant — skip the global one
  const hideGlobalNarad = location.startsWith("/students-corner");
  return (
    <div className="flex flex-col min-h-screen">
      <Navbar />
      <main className="flex-grow pt-[72px]">
        {children}
      </main>
      <Footer />
      {!hideGlobalNarad && <NaradJi />}
    </div>
  );
}

function Router() {
  return (
    <Switch>
      <Route path="/admin/:rest*" component={AdminApp} />
      <Route path="/admin" component={AdminApp} />
      <Route>
        <PublicLayout>
          <Switch>
            <Route path="/" component={Home} />
            <Route path="/about" component={About} />
            <Route path="/courses" component={Courses} />
            <Route path="/announcements" component={Announcements} />
            <Route path="/calendar" component={Calendar} />
            <Route path="/parents" component={ParentsPortal} />
            <Route path="/register" component={Register} />
            <Route path="/policies" component={Policies} />
            <Route path="/students-corner" component={StudentsCorner} />
            <Route path="/contact" component={Contact} />
            <Route component={NotFound} />
          </Switch>
        </PublicLayout>
      </Route>
    </Switch>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
          <PageErrorBoundary>
            <Router />
          </PageErrorBoundary>
        </WouterRouter>
        <Toaster theme="light" richColors closeButton expand />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
