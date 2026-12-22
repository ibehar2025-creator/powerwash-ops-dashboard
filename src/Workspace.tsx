import { lazy, Suspense, useState } from "react";
import { useAuth } from "./lib/authContext";
const EmployeeWorkspace = lazy(() =>
  import("./components/EmployeeWorkspace").then((m) => ({
    default: m.EmployeeWorkspace,
  })),
);
const SalesmanWorkspace = lazy(() =>
  import("./components/SalesmanWorkspace").then((m) => ({
    default: m.SalesmanWorkspace,
  })),
);
const OwnerDashboard = lazy(() => import("./App"));
export default function Workspace() {
  return (
    <Suspense fallback={<p className="p-6">Loading workspace…</p>}>
      <App />
    </Suspense>
  );
}
function App() {
  const { user } = useAuth();
  const [preview, setPreview] = useState<
    "employee" | "contractor" | "salesman" | null
  >(null);
  if (user.role === "employee") return <EmployeeWorkspace />;
  if (user.role === "salesman") return <SalesmanWorkspace />;
  if (preview === "contractor")
    return (
      <EmployeeWorkspace
        preview
        contractor
        onExitPreview={() => setPreview(null)}
      />
    );
  if (preview === "employee")
    return <EmployeeWorkspace preview onExitPreview={() => setPreview(null)} />;
  if (preview === "salesman")
    return <SalesmanWorkspace preview onExitPreview={() => setPreview(null)} />;
  return (
    <OwnerDashboard
      onPreviewContractor={() => setPreview("contractor")}
      onPreviewEmployee={() => setPreview("employee")}
      onPreviewSalesman={() => setPreview("salesman")}
    />
  );
}
