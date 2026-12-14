import React, { useState, useEffect, useCallback } from 'react';
import { jsPDF } from 'jspdf';
import { toast } from 'sonner';
import { Loader2, RefreshCw, Download } from 'lucide-react';
import { Card } from './ui/card';
import { Button } from './ui/button';
import { adminAnalyticsApi, adminQaApi } from '../lib/api';

const BUCKETS = [
  { key: 'range_0_20', label: '0-20' },
  { key: 'range_20_40', label: '20-40' },
  { key: 'range_40_60', label: '40-60' },
  { key: 'range_60_80', label: '60-80' },
  { key: 'range_80_100', label: '80-100' },
];

const StatCard = ({ label, value, testId }) => (
  <Card className="p-4" data-testid={testId}>
    <p className="text-xs text-slate-500">{label}</p>
    <p className="text-2xl font-bold text-slate-900">{value}</p>
  </Card>
);

export const AdminAnalyticsPanel = () => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const resp = await adminAnalyticsApi.getAnalytics();
      setData(resp.data);
    } catch (err) {
      toast.error('Failed to load analytics');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const exportPdf = async () => {
    if (!data) return;
    setExporting(true);
    try {
      const doc = new jsPDF();
      let y = 15;
      const line = (text, size = 10) => {
        if (y > 280) {
          doc.addPage();
          y = 15;
        }
        doc.setFontSize(size);
        doc.text(String(text), 14, y);
        y += size === 10 ? 6 : 9;
      };

      line('CHED QA Certificate Analytics Report', 16);
      line(`Generated: ${new Date().toLocaleString()}`);
      line('');
      line(`Certificates valued: ${data.total_certificates_valued}`);
      line(`Average CVS: ${data.average_cvs ?? 'N/A'}`);
      line('');
      line('CVS Score Distribution', 13);
      BUCKETS.forEach((b) => line(`  ${b.label}: ${data.cvs_distribution[b.key]}`));
      line('');
      line('Issuer Verification', 13);
      line(`  Verified certificates: ${data.issuer_verification.verified_certificates}`);
      line(`  Unverified certificates: ${data.issuer_verification.unverified_certificates}`);
      line(`  Active registered issuers: ${data.issuer_verification.registered_active_issuers}`);
      line('');
      line('Credit Overrides', 13);
      line(`  Decided matches: ${data.credit_overrides.decided_matches}`);
      line(`  Overridden: ${data.credit_overrides.overridden_matches}`);
      line(`  Override rate: ${data.credit_overrides.override_rate_percent}%`);

      // Add the QA audit log entries (best effort)
      try {
        const resp = await adminQaApi.listAuditLogs({});
        const logs = resp.data?.audit_logs || resp.data?.entries || resp.data?.logs || [];
        line('');
        line(`QA Audit Log (${logs.length} entries)`, 13);
        logs.slice(0, 200).forEach((e) => {
          line(
            `${(e.timestamp || '').slice(0, 19)} | ${e.action || ''} | ${e.actor_email || ''} | ${e.application_reference || ''}`,
            8
          );
        });
      } catch (e) {
        line('(Audit log entries could not be loaded)');
      }

      doc.save(`ched-qa-analytics-${new Date().toISOString().slice(0, 10)}.pdf`);
      toast.success('QA analytics PDF downloaded.');
    } catch (err) {
      toast.error('Failed to create PDF');
    } finally {
      setExporting(false);
    }
  };

  if (loading) {
    return (
      <div className="flex justify-center p-8">
        <Loader2 className="w-6 h-6 animate-spin" />
      </div>
    );
  }
  if (!data) return <p className="p-4 text-sm text-slate-500">No analytics available.</p>;

  const maxBucket = Math.max(1, ...BUCKETS.map((b) => data.cvs_distribution[b.key] || 0));

  return (
    <div className="space-y-4" data-testid="admin-analytics-panel">
      <div className="flex items-center justify-between">
        <h3 className="text-lg font-semibold">Certificate Analytics</h3>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={load}>
            <RefreshCw className="w-3.5 h-3.5 mr-1" /> Refresh
          </Button>
          <Button size="sm" onClick={exportPdf} disabled={exporting} data-testid="admin-analytics-export-pdf">
            {exporting ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <Download className="w-3.5 h-3.5 mr-1" />}
            Export PDF
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <StatCard label="Certificates valued" value={data.total_certificates_valued} testId="stat-total" />
        <StatCard label="Average CVS" value={data.average_cvs ?? 'N/A'} testId="stat-avg-cvs" />
        <StatCard label="Verified issuers (certs)" value={data.issuer_verification.verified_certificates} testId="stat-verified" />
        <StatCard label="Override rate" value={`${data.credit_overrides.override_rate_percent}%`} testId="stat-override" />
      </div>

      <Card className="p-4">
        <p className="text-sm font-medium mb-3">CVS Score Distribution</p>
        <div className="space-y-2">
          {BUCKETS.map((b) => {
            const count = data.cvs_distribution[b.key] || 0;
            return (
              <div key={b.key} className="flex items-center gap-3 text-xs">
                <span className="w-14 text-slate-500">{b.label}</span>
                <div className="flex-1 bg-slate-100 rounded h-4">
                  <div className="bg-blue-600 h-4 rounded" style={{ width: `${(count / maxBucket) * 100}%` }} />
                </div>
                <span className="w-8 text-right">{count}</span>
              </div>
            );
          })}
        </div>
      </Card>
    </div>
  );
};

export default AdminAnalyticsPanel;