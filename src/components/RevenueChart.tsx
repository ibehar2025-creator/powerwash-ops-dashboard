import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { currency, cumulativeRevenueOverTime } from "../lib/calculations";
export default function RevenueChart({
  visibleRevenue,
}: {
  visibleRevenue: ReturnType<typeof cumulativeRevenueOverTime>;
}) {
  return (
    <ResponsiveContainer width="100%" height="100%">
      <AreaChart
        data={visibleRevenue}
        margin={{ top: 8, right: 12, left: 0, bottom: 0 }}
      >
        <defs>
          <linearGradient id="revenueGrowthFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#087f8c" stopOpacity={0.3} />
            <stop offset="100%" stopColor="#087f8c" stopOpacity={0.03} />
          </linearGradient>
        </defs>
        <CartesianGrid
          strokeDasharray="3 3"
          vertical={false}
          stroke="#cbd5e1"
          opacity={0.5}
        />
        <XAxis
          dataKey="timestamp"
          type="number"
          scale="time"
          domain={["dataMin", "dataMax"]}
          tickCount={7}
          minTickGap={28}
          tickFormatter={(value) =>
            new Date(Number(value)).toLocaleDateString("en-US", {
              month: "2-digit",
              day: "2-digit",
              timeZone: "UTC",
            })
          }
          tick={{ fill: "#64748b", fontSize: 11 }}
          axisLine={false}
          tickLine={false}
        />
        <YAxis
          width={48}
          tickFormatter={(value) => `$${Math.round(Number(value) / 1000)}k`}
          tick={{ fill: "#64748b", fontSize: 11 }}
          axisLine={false}
          tickLine={false}
        />
        <Tooltip
          formatter={(value) => [
            currency.format(Number(value)),
            "Total revenue",
          ]}
          labelFormatter={(value) =>
            new Date(Number(value)).toLocaleDateString("en-US", {
              month: "short",
              day: "numeric",
              year: "numeric",
              timeZone: "UTC",
            })
          }
          contentStyle={{
            borderRadius: 6,
            borderColor: "#cbd5e1",
            fontSize: 12,
          }}
        />
        <Area
          isAnimationActive={false}
          type="stepAfter"
          dataKey="total"
          stroke="#087f8c"
          strokeWidth={3}
          fill="url(#revenueGrowthFill)"
          dot={{ r: 3, fill: "#087f8c", stroke: "#ffffff", strokeWidth: 1 }}
          activeDot={{ r: 6, strokeWidth: 2 }}
        />
      </AreaChart>
    </ResponsiveContainer>
  );
}
