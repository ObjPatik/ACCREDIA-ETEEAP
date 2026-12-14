import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { Navbar } from '../components/Navbar';
import { Card } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import { applicationApi, dashboardApi, programApi, adminQaApi, accreditedIssuerApi } from '../lib/api';
import { CERTIFICATE_RUBRIC_PREVIEW } from '../lib/certificateRubricPreview';
import {
  Users, FileText, GraduationCap, BookOpen, Loader2, BarChart, Scale,
  ShieldCheck, Download, Search, RefreshCw, CheckCircle2, AlertTriangle, Lock
} from 'lucide-react';
import { toast } from 'sonner';
import { AdminAnalyticsPanel } from '../components/AdminAnalyticsPanel';

const ACTION_OPTIONS = [
  { value: 'all', label: 'All Actions' },
  { value: 'certificate_uploaded', label: 'Certificate Uploaded' },
  { value: 'certificate_extraction', label: 'Certificate Extraction' },
  { value: 'cvs_scored', label: 'CVS Scored' },
  { value: 'match_approved', label: 'Match Approved' },
  { value: 'match_rejected', label: 'Match Rejected' },
  { value: 'evaluator_override', label: 'Evaluator Override' },
  { value: 'rapid_endorse', label: 'Rapid Endorse' },
  { value: 'ched_qa_endorsed', label: 'CHED QA Endorsed' },
  { value: 'uat_feedback_recorded', label: 'UAT Feedback Recorded' },
];

export const AdminDashboard = () => {
  const navigate = useNavigate();
  const [stats, setStats] = useState({});
  const [applications, setApplications] = useState([]);
  const [curriculum, setCurriculum] = useState([]);
  const [qaData, setQaData] = useState(null);
  const [qaLoading, setQaLoading] = useState(false);
  const [qaSearch, setQaSearch] = useState('');
  const [qaActionFilter, setQaActionFilter] = useState('all');
  const [verifyingChain, setVerifyingChain] = useState(false);
  const [exportingFormat, setExportingFormat] = useState(null);
  const [rubricPreview, setRubricPreview] = useState({
    ...CERTIFICATE_RUBRIC_PREVIEW.weights,
    contact_hours_benchmark: CERTIFICATE_RUBRIC_PREVIEW.contactHoursBenchmark,
  });
  const [issuers, setIssuers] = useState([]);
  const [issuerLoading, setIssuerLoading] = useState(false);
  const [issuerForm, setIssuerForm] = useState(null);
  const [issuerSaving, setIssuerSaving] = useState(false);
  const [issuerUpdatingId, setIssuerUpdatingId] = useState(null);
  const [loading, setLoading] = useState(true);

  const loadQaAuditLogs = useCallback(async (search = qaSearch, action = qaActionFilter) => {
    setQaLoading(true);
    try {
      const params = {};
      if (action && action !== 'all') params.action = action;
      if (search && search.trim()) params.search = search.trim();
      const resp = await adminQaApi.listAuditLogs(params);
      setQaData(resp.data);
    } catch (err) {
      toast.error('Failed to load CHED QA audit logs');
    } finally {
      setQaLoading(false);
    }
  }, [qaSearch, qaActionFilter]);

  const loadData = async () => {
    try {
      const [statsResp, appsResp, programsResp, qaResp] = await Promise.all([
        dashboardApi.getStats(),
        applicationApi.list(),
        programApi.list(),
        adminQaApi.listAuditLogs().catch(() => ({ data: null })),
      ]);

      setStats(statsResp.data);
      setApplications(appsResp.data);
      if (qaResp?.data) {
        setQaData(qaResp.data);
      }
      if (programsResp.data.length > 0) {
        const curr = await programApi.curriculum(programsResp.data[0].id);
        setCurriculum(curr.data);
      }
    } catch (err) {
      toast.error('Failed to load admin data');
    }
    setLoading(false);
  };

  const loadIssuerRegistry = useCallback(async () => {
    setIssuerLoading(true);
    try {
      const response = await accreditedIssuerApi.list();
      const data = response.data;
      setIssuers(Array.isArray(data) ? data : data?.results || []);
    } catch (err) {
      toast.error(err.response?.data?.detail || 'Failed to load issuer registry');
    } finally {
      setIssuerLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
    loadIssuerRegistry();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadIssuerRegistry]);

  const handleSaveIssuer = async (event) => {
    event.preventDefault();
    if (!issuerForm) return;

    const issuerName = issuerForm.issuer_name.trim();
    if (!issuerName) {
      toast.error('Issuer name is required');
      return;
    }

    const payload = {
      issuer_name: issuerName,
      aliases: issuerForm.aliases
        .split(',')
        .map(alias => alias.trim())
        .filter(Boolean),
      is_active: Boolean(issuerForm.is_active),
    };

    setIssuerSaving(true);
    try {
      const response = issuerForm.id
        ? await accreditedIssuerApi.update(issuerForm.id, payload)
        : await accreditedIssuerApi.create(payload);
      const savedIssuer = response.data;
      setIssuers(previous => {
        const updated = issuerForm.id
          ? previous.map(issuer => issuer.id === savedIssuer.id ? savedIssuer : issuer)
          : [...previous, savedIssuer];
        return updated.sort((first, second) => first.issuer_name.localeCompare(second.issuer_name));
      });
      setIssuerForm(null);
      toast.success(issuerForm.id ? 'Issuer updated' : 'Issuer added inactive');
    } catch (err) {
      const message = err.response?.data?.issuer_name?.[0]
        || err.response?.data?.aliases?.[0]
        || err.response?.data?.detail
        || err.response?.data?.non_field_errors?.[0]
        || 'Failed to save issuer';
      toast.error(message);
    } finally {
      setIssuerSaving(false);
    }
  };

  const handleToggleIssuer = async (issuer) => {
    setIssuerUpdatingId(issuer.id);
    try {
      const response = await accreditedIssuerApi.update(issuer.id, {
        is_active: !issuer.is_active,
      });
      setIssuers(previous => previous.map(item => (
        item.id === issuer.id ? response.data : item
      )));
      toast.success(issuer.is_active ? 'Issuer deactivated' : 'Issuer activated');
    } catch (err) {
      toast.error(err.response?.data?.detail || 'Failed to update issuer status');
    } finally {
      setIssuerUpdatingId(null);
    }
  };

  const handleVerifyChain = async () => {
    setVerifyingChain(true);
    try {
      const resp = await adminQaApi.verifyChain();
      const result = resp.data;
      setQaData((prev) => (prev ? { ...prev, chain_verification: result } : prev));
      if (result.valid) {
        toast.success(`Hash chain verified: ${result.verified_entries}/${result.total_entries} immutable entries intact.`);
      } else {
        toast.error(`Integrity alert: ${result.broken_entries?.length || 0} entries failed hash verification.`);
      }
    } catch {
      toast.error('Failed to verify audit hash chain');
    } finally {
      setVerifyingChain(false);
    }
  };

  const handleExportQa = async (exportFormat) => {
    setExportingFormat(exportFormat);
    try {
      const params = {};
      if (qaActionFilter && qaActionFilter !== 'all') params.action = qaActionFilter;
      if (qaSearch && qaSearch.trim()) params.search = qaSearch.trim();

      const resp = await adminQaApi.exportAuditLogs(params, exportFormat);
      const blob =
        exportFormat === 'csv'
          ? (resp.data instanceof Blob ? resp.data : new Blob([resp.data], { type: 'text/csv;charset=utf-8;' }))
          : new Blob([JSON.stringify(resp.data, null, 2)], { type: 'application/json' });

      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const dateStamp = new Date().toISOString().slice(0, 10);
      link.setAttribute('download', `ched-qa-audit-export-${dateStamp}.${exportFormat}`);
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
      toast.success(`Admin CHED QA Audit Export (${exportFormat.toUpperCase()}) downloaded.`);
    } catch (err) {
      toast.error('Failed to export QA audit logs');
    } finally {
      setExportingFormat(null);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-gray-50">
        <Navbar />
        <div className="flex items-center justify-center py-32">
          <Loader2 className="w-8 h-8 animate-spin text-maroon" />
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50">
      <Navbar />
      
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8" data-testid="admin-dashboard">
        <div className="mb-8">
          <h1 className="font-serif text-3xl sm:text-4xl font-bold mb-2">Admin Dashboard</h1>
          <p className="text-gray-600">Manage users, applications, and curriculum.</p>
        </div>

        {/* Stats */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 mb-8">
          <Card className="p-5 border-gray-200">
            <Users className="w-7 h-7 text-maroon mb-2" />
            <div className="text-2xl font-bold">{stats.total_users || 0}</div>
            <div className="text-xs text-gray-600">Total Users</div>
          </Card>
          <Card className="p-5 border-gray-200">
            <FileText className="w-7 h-7 text-blue-600 mb-2" />
            <div className="text-2xl font-bold">{stats.total_applications || 0}</div>
            <div className="text-xs text-gray-600">Applications</div>
          </Card>
          <Card className="p-5 border-gray-200">
            <BarChart className="w-7 h-7 text-yellow-600 mb-2" />
            <div className="text-2xl font-bold">{stats.pending_applications || 0}</div>
            <div className="text-xs text-gray-600">In Progress</div>
          </Card>
          <Card className="p-5 border-gray-200">
            <GraduationCap className="w-7 h-7 text-green-600 mb-2" />
            <div className="text-2xl font-bold">{stats.finalized_applications || 0}</div>
            <div className="text-xs text-gray-600">Completed</div>
          </Card>
        </div>

        {/* Tabs */}
        <Tabs defaultValue="applications">
          <TabsList className="mb-6">
            <TabsTrigger value="applications" data-testid="admin-tab-applications">Applications</TabsTrigger>
            <TabsTrigger value="curriculum" data-testid="admin-tab-curriculum">Curriculum</TabsTrigger>
            <TabsTrigger value="rubric" data-testid="admin-tab-rubric">Rubric &amp; Issuers</TabsTrigger>
            <TabsTrigger value="users" data-testid="admin-tab-users">Users</TabsTrigger>
            <TabsTrigger value="analytics" data-testid="admin-tab-analytics">Analytics</TabsTrigger>
            <TabsTrigger value="qa-audit" data-testid="admin-tab-qa-audit" className="flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-purple-700" />
              CHED QA Audit Trail
              {qaData?.total_entries > 0 && (
                <Badge className="ml-1 bg-purple-100 text-purple-900 text-[10px] px-1.5 py-0">
                  {qaData.total_entries}
                </Badge>
              )}
            </TabsTrigger>
          </TabsList>
          
          <TabsContent value="applications">
            <Card className="p-5 border-gray-200">
              <h2 className="font-serif font-semibold text-xl mb-4">All Applications ({applications.length})</h2>
              <div className="space-y-2 max-h-[600px] overflow-y-auto">
                {applications.length === 0 ? (
                  <p className="text-gray-500 text-center py-8">No applications yet</p>
                ) : (
                  applications.map(app => (
                    <button
                      key={app.id}
                      type="button"
                      className="w-full text-left border border-gray-200 rounded-lg p-3 hover:border-maroon/30 hover:shadow-sm smooth-transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-maroon"
                      onClick={() => navigate(`/evaluator/review/${app.id}`)}
                      aria-label={`View application for ${app.applicant?.full_name || 'applicant'}`}
                      data-testid={`admin-app-${app.id}`}
                    >
                      <div className="flex items-center justify-between">
                        <div>
                          <div className="font-semibold">{app.applicant?.full_name}</div>
                          <div className="text-xs text-gray-500">{app.applicant?.email}</div>
                          <div className="text-xs text-gray-500 mt-1">
                            Created {new Date(app.created_at).toLocaleDateString()}
                          </div>
                        </div>
                        <Badge variant="outline">{app.status?.replace('_', ' ').toUpperCase()}</Badge>
                      </div>
                    </button>
                  ))
                )}
              </div>
            </Card>
          </TabsContent>
          
          <TabsContent value="curriculum">
            <Card className="p-5 border-gray-200">
              <h2 className="font-serif font-semibold text-xl mb-4">BSIT Curriculum ({curriculum.length} subjects)</h2>
              <div className="grid md:grid-cols-2 gap-3 max-h-[600px] overflow-y-auto">
                {curriculum.length === 0 ? (
                  <p className="text-gray-500 text-center py-8 col-span-2">No curriculum subjects</p>
                ) : (
                  curriculum.map(subj => (
                    <div key={subj.id} className="border border-gray-200 rounded-lg p-3" data-testid={`curriculum-${subj.code}`}>
                      <div className="flex items-center justify-between mb-1">
                        <span className="font-mono font-semibold text-maroon">{subj.code}</span>
                        <Badge variant="outline" className="text-xs">{subj.units} units</Badge>
                      </div>
                      <div className="text-sm font-medium">{subj.title}</div>
                      <div className="text-xs text-gray-500 mt-1">
                        Year {subj.year}, Semester {subj.semester}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </Card>
          </TabsContent>

          <TabsContent value="rubric">
            <div className="space-y-4">
              <Card className="border-amber-200 bg-amber-50/70 p-4">
                <div className="flex items-start gap-3">
                  <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" />
                  <div>
                    <h2 className="font-semibold text-amber-950">Rubric weights are preview-only</h2>
                    <p className="mt-1 text-sm text-amber-900">
                      Rubric weight edits are temporary and do not affect certificate scores. Issuer registry
                      changes are saved and used to recognize issuer names, but do not authenticate certificates.
                    </p>
                  </div>
                </div>
              </Card>

              <div className="grid gap-4 xl:grid-cols-2">
                <Card className="border-gray-200 p-5">
                  <div className="mb-5 flex items-start gap-3">
                    <Scale className="mt-1 h-6 w-6 text-maroon" />
                    <div>
                      <h2 className="font-serif text-xl font-semibold">Certificate valuation rubric</h2>
                      <p className="mt-1 text-sm text-gray-600">
                        Draft MCDA weights for the certificate review criteria.
                      </p>
                    </div>
                  </div>

                  <div className="space-y-4">
                    {CERTIFICATE_RUBRIC_PREVIEW.criteria.map(({ field, label }) => (
                      <div key={field} className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[1fr_120px]">
                        <label htmlFor={`preview-${field}`} className="text-sm text-gray-700">{label}</label>
                        <div className="relative">
                          <Input
                            id={`preview-${field}`}
                            type="number"
                            min="0"
                            max="100"
                            step="1"
                            value={rubricPreview[field]}
                            onChange={event => setRubricPreview(previous => ({
                              ...previous,
                              [field]: Number(event.target.value),
                            }))}
                            className="pr-8"
                          />
                          <span className="absolute right-3 top-2 text-sm text-gray-500">%</span>
                        </div>
                      </div>
                    ))}

                    <div className="flex items-center justify-between border-t border-gray-200 pt-3">
                      <span className="text-sm font-semibold text-gray-800">Weight total</span>
                      <Badge className={`
                        ${rubricPreview.issuer_tier + rubricPreview.contact_hours + rubricPreview.assessment_rigor + rubricPreview.recency === 100
                          ? 'bg-green-100 text-green-800'
                          : 'bg-red-100 text-red-800'}
                      `}>
                        {rubricPreview.issuer_tier + rubricPreview.contact_hours + rubricPreview.assessment_rigor + rubricPreview.recency}%
                      </Badge>
                    </div>

                    <div className="grid grid-cols-1 items-center gap-2 sm:grid-cols-[1fr_160px]">
                      <label htmlFor="preview-hours-benchmark" className="text-sm text-gray-700">
                        Contact-hour benchmark
                      </label>
                      <div className="relative">
                        <Input
                          id="preview-hours-benchmark"
                          type="number"
                          min="1"
                          step="1"
                          value={rubricPreview.contact_hours_benchmark}
                          onChange={event => setRubricPreview(previous => ({
                            ...previous,
                            contact_hours_benchmark: Number(event.target.value),
                          }))}
                          className="pr-12"
                        />
                        <span className="absolute right-3 top-2 text-sm text-gray-500">hours</span>
                      </div>
                    </div>
                    <p className="text-xs text-gray-500">
                      Current draft uses 54 hours as the 3-unit lab-equivalent benchmark; confirm the policy basis before activation.
                    </p>
                  </div>
                </Card>

                <Card className="border-gray-200 p-5">
                  <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h2 className="font-serif text-xl font-semibold">Accredited issuer registry</h2>
                      <p className="mt-1 text-sm text-gray-600">
                        Active entries are checked against extracted issuer names and aliases.
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => setIssuerForm({
                        id: null,
                        issuer_name: '',
                        aliases: '',
                        is_active: false,
                      })}
                      disabled={issuerLoading || issuerSaving}
                    >
                      Add issuer
                    </Button>
                  </div>

                  <p className="mb-3 text-xs text-amber-800">
                    New issuers start inactive. Activate only after confirming the organization is recognized by CIT-U.
                  </p>

                  {issuerForm && (
                    <form onSubmit={handleSaveIssuer} className="mb-4 space-y-3 rounded-lg border border-gray-200 bg-gray-50 p-3">
                      <div className="grid gap-3 md:grid-cols-2">
                        <div>
                          <label htmlFor="issuer-name" className="mb-1 block text-xs font-medium text-gray-700">
                            Issuer name
                          </label>
                          <Input
                            id="issuer-name"
                            value={issuerForm.issuer_name}
                            onChange={event => setIssuerForm(previous => ({
                              ...previous,
                              issuer_name: event.target.value,
                            }))}
                            maxLength={255}
                            required
                          />
                        </div>
                        <div>
                          <label htmlFor="issuer-aliases" className="mb-1 block text-xs font-medium text-gray-700">
                            Aliases (comma-separated)
                          </label>
                          <Input
                            id="issuer-aliases"
                            value={issuerForm.aliases}
                            onChange={event => setIssuerForm(previous => ({
                              ...previous,
                              aliases: event.target.value,
                            }))}
                            placeholder="e.g. short name, alternate spelling"
                          />
                        </div>
                      </div>
                      <label className="flex items-center gap-2 text-sm text-gray-700">
                        <input
                          type="checkbox"
                          checked={issuerForm.is_active}
                          onChange={event => setIssuerForm(previous => ({
                            ...previous,
                            is_active: event.target.checked,
                          }))}
                        />
                        Active for issuer screening
                      </label>
                      <div className="flex flex-wrap gap-2">
                        <Button type="submit" disabled={issuerSaving}>
                          {issuerSaving ? 'Saving...' : issuerForm.id ? 'Update issuer' : 'Add issuer'}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => setIssuerForm(null)}
                          disabled={issuerSaving}
                        >
                          Cancel
                        </Button>
                      </div>
                    </form>
                  )}

                  <div className="overflow-x-auto rounded-lg border border-gray-200">
                    <table className="w-full text-left text-sm">
                      <thead className="bg-gray-50 text-xs font-semibold uppercase tracking-wide text-gray-600">
                        <tr>
                          <th className="px-3 py-2.5">Issuer</th>
                          <th className="px-3 py-2.5">Alias</th>
                          <th className="px-3 py-2.5">Status</th>
                          <th className="px-3 py-2.5 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-100">
                        {issuerLoading ? (
                          <tr>
                            <td colSpan={4} className="px-3 py-6 text-center text-sm text-gray-500">
                              <Loader2 className="mr-2 inline h-4 w-4 animate-spin" />
                              Loading issuers...
                            </td>
                          </tr>
                        ) : issuers.length === 0 ? (
                          <tr>
                            <td colSpan={4} className="px-3 py-6 text-center text-sm text-gray-500">
                              No issuer records yet. Add an issuer to start the registry.
                            </td>
                          </tr>
                        ) : issuers.map(issuer => (
                          <tr key={issuer.id}>
                            <td className="px-3 py-3 font-medium text-gray-800">{issuer.issuer_name}</td>
                            <td className="px-3 py-3 text-gray-600">
                              {issuer.aliases?.length ? issuer.aliases.join(', ') : '—'}
                            </td>
                            <td className="px-3 py-3">
                              <Badge
                                variant="outline"
                                className={issuer.is_active
                                  ? 'border-green-300 bg-green-50 text-green-800'
                                  : 'border-gray-300 bg-gray-50 text-gray-700'}
                              >
                                {issuer.is_active ? 'Active' : 'Inactive'}
                              </Badge>
                            </td>
                            <td className="px-3 py-3 text-right">
                              <div className="inline-flex gap-2">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  onClick={() => setIssuerForm({
                                    id: issuer.id,
                                    issuer_name: issuer.issuer_name,
                                    aliases: (issuer.aliases || []).join(', '),
                                    is_active: issuer.is_active,
                                  })}
                                  disabled={issuerSaving || issuerUpdatingId === issuer.id}
                                >
                                  Edit
                                </Button>
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  onClick={() => handleToggleIssuer(issuer)}
                                  disabled={issuerSaving || issuerUpdatingId === issuer.id}
                                >
                                  {issuerUpdatingId === issuer.id
                                    ? 'Updating...'
                                    : issuer.is_active ? 'Deactivate' : 'Activate'}
                                </Button>
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <p className="mt-3 text-xs text-gray-500">
                    An active match means the issuer is recognized in this registry; the Chair must still verify the individual certificate.
                  </p>
                </Card>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-gray-200 bg-white p-4">
                <p className="text-sm text-gray-600">
                  Issuer changes are live. Rubric weights remain a preview until the criteria and standards alignment are approved.
                </p>
                <Button type="button" disabled title="Saving is disabled in this mockup">
                  Save active rubric
                </Button>
              </div>
            </div>
          </TabsContent>
          
          <TabsContent value="users">
            <Card className="p-5 border-gray-200">
              <h2 className="font-serif font-semibold text-xl mb-4">User Statistics</h2>
              <div className="grid sm:grid-cols-3 gap-4">
                <div className="border border-gray-200 rounded-lg p-4 text-center">
                  <div className="text-3xl font-bold text-maroon">{stats.total_applicants || 0}</div>
                  <div className="text-sm text-gray-600 mt-1">Applicants</div>
                </div>
                <div className="border border-gray-200 rounded-lg p-4 text-center">
                  <div className="text-3xl font-bold text-maroon">{stats.total_evaluators || 0}</div>
                  <div className="text-sm text-gray-600 mt-1">Evaluators</div>
                </div>
                <div className="border border-gray-200 rounded-lg p-4 text-center">
                  <div className="text-3xl font-bold text-maroon">{stats.total_users || 0}</div>
                  <div className="text-sm text-gray-600 mt-1">Total Users</div>
                </div>
              </div>
            </Card>
          </TabsContent>

          <TabsContent value="analytics">
            <AdminAnalyticsPanel />
          </TabsContent>

          <TabsContent value="qa-audit" data-testid="admin-qa-audit-panel">
            <div className="space-y-4">
              {/* QA Compliance Summary Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
                <Card className="p-4 border-purple-200 bg-purple-50/40">
                  <div className="text-xs uppercase font-semibold text-purple-800">Immutable Audit Entries</div>
                  <div className="text-2xl font-bold text-purple-950 mt-1">{qaData?.total_entries ?? 0}</div>
                  <div className="text-[11px] text-purple-700 mt-0.5">
                    Extractions: {qaData?.action_counts?.certificate_extraction || 0} · CVS: {qaData?.action_counts?.cvs_scored || 0} · Overrides: {qaData?.action_counts?.evaluator_override || 0}
                  </div>
                </Card>

                <Card className="p-4 border-emerald-200 bg-emerald-50/40">
                  <div className="text-xs uppercase font-semibold text-emerald-800 flex items-center gap-1">
                    <Lock className="w-3.5 h-3.5" />
                    SHA-256 Chain Status
                  </div>
                  <div className="text-lg font-bold text-emerald-900 mt-1 flex items-center gap-1.5">
                    {qaData?.chain_verification?.valid === false ? (
                      <>
                        <AlertTriangle className="w-5 h-5 text-red-600" />
                        <span className="text-red-700">Tamper Alert</span>
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-5 h-5 text-emerald-600" />
                        <span>Verified Intact</span>
                      </>
                    )}
                  </div>
                  <div className="text-[11px] font-mono text-emerald-700 mt-0.5 truncate">
                    Hash: {String(qaData?.chain_verification?.latest_hash || 'GENESIS').slice(0, 16)}...
                  </div>
                </Card>

                <Card className="p-4 border-cyan-200 bg-cyan-50/40">
                  <div className="text-xs uppercase font-semibold text-cyan-800">UAT SUS Benchmark</div>
                  <div className="text-2xl font-bold text-cyan-950 mt-1">
                    {qaData?.uat_metrics?.average_sus_score !== null && qaData?.uat_metrics?.average_sus_score !== undefined
                      ? `${qaData.uat_metrics.average_sus_score} / 100`
                      : 'Target ≥ 75.0'}
                  </div>
                  <div className="text-[11px] text-cyan-800 mt-0.5">
                    Recorded UAT Sessions: n = {qaData?.uat_metrics?.recorded_sessions ?? 0}
                  </div>
                </Card>

                <Card className="p-4 border-amber-200 bg-amber-50/40">
                  <div className="text-xs uppercase font-semibold text-amber-800">Turnaround Reduction</div>
                  <div className="text-2xl font-bold text-amber-950 mt-1">
                    {qaData?.uat_metrics?.average_turnaround_reduction_pct !== null && qaData?.uat_metrics?.average_turnaround_reduction_pct !== undefined
                      ? `${qaData.uat_metrics.average_turnaround_reduction_pct}%`
                      : 'Goal ≥ 70.0%'}
                  </div>
                  <div className="text-[11px] text-amber-800 mt-0.5">
                    CHED CMO No. 25 s. 2015 Compliance
                  </div>
                </Card>
              </div>

              {/* Filters & Export Toolbar */}
              <Card className="p-5 border-gray-200 space-y-4">
                <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
                  <div>
                    <h2 className="font-serif font-semibold text-xl text-gray-900">
                      CHED QA Immutable Certificate Audit Log &amp; Export
                    </h2>
                    <p className="text-xs text-gray-500">
                      Append-only record of all certificate extractions, CVS scores, evaluator overrides, and QA endorsements.
                    </p>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={handleVerifyChain}
                      disabled={verifyingChain}
                      className="text-xs h-8 border-purple-300 text-purple-800 hover:bg-purple-50"
                      data-testid="admin-qa-verify-chain"
                    >
                      {verifyingChain ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <ShieldCheck className="w-3.5 h-3.5 mr-1" />}
                      Verify Hash Chain
                    </Button>
                    <Button
                      size="sm"
                      onClick={() => handleExportQa('csv')}
                      disabled={exportingFormat === 'csv'}
                      className="bg-maroon hover:bg-maroon-dark text-white text-xs h-8 font-semibold"
                      data-testid="admin-qa-export-csv"
                    >
                      {exportingFormat === 'csv' ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <Download className="w-3.5 h-3.5 mr-1" />}
                      Export QA CSV
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => handleExportQa('json')}
                      disabled={exportingFormat === 'json'}
                      className="text-xs h-8 border-maroon/40 text-maroon hover:bg-maroon/5"
                      data-testid="admin-qa-export-json"
                    >
                      {exportingFormat === 'json' ? <Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> : <Download className="w-3.5 h-3.5 mr-1" />}
                      Export QA JSON
                    </Button>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 pt-2 border-t border-gray-100">
                  <div className="relative flex-1">
                    <Search className="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <Input
                      value={qaSearch}
                      onChange={(e) => setQaSearch(e.target.value)}
                      onKeyDown={(e) => e.key === 'Enter' && loadQaAuditLogs(qaSearch, qaActionFilter)}
                      placeholder="Search by applicant, user ID, certificate title, credential ID, or rationale..."
                      className="pl-9 text-xs h-8"
                      data-testid="admin-qa-search"
                    />
                  </div>
                  <select
                    value={qaActionFilter}
                    onChange={(e) => {
                      setQaActionFilter(e.target.value);
                      loadQaAuditLogs(qaSearch, e.target.value);
                    }}
                    className="border border-gray-300 rounded px-2.5 h-8 text-xs bg-white text-gray-800"
                    data-testid="admin-qa-action-filter"
                  >
                    {ACTION_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => loadQaAuditLogs(qaSearch, qaActionFilter)}
                    disabled={qaLoading}
                    className="h-8 text-xs"
                  >
                    {qaLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" /> : <RefreshCw className="w-3.5 h-3.5 mr-1" />}
                    Filter
                  </Button>
                </div>

                {/* Audit Table */}
                <div className="overflow-x-auto border border-gray-200 rounded-lg">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-gray-50 border-b border-gray-200 text-[11px] uppercase tracking-wider text-gray-600">
                      <tr>
                        <th className="py-2.5 px-3">Timestamp (UTC)</th>
                        <th className="py-2.5 px-3">User ID / Actor</th>
                        <th className="py-2.5 px-3">Action</th>
                        <th className="py-2.5 px-3">Applicant / Certificate</th>
                        <th className="py-2.5 px-3 text-center">CVS</th>
                        <th className="py-2.5 px-3">Rationale &amp; Hash</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {!qaData?.entries || qaData.entries.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="py-10 text-center text-gray-500 italic">
                            No immutable audit trail entries match the current filter.
                          </td>
                        </tr>
                      ) : (
                        qaData.entries.slice().reverse().map((entry) => (
                          <tr key={entry.id} className="hover:bg-gray-50/70">
                            <td className="py-2.5 px-3 font-mono text-[11px] text-gray-600 whitespace-nowrap align-top">
                              {entry.timestamp ? new Date(entry.timestamp).toLocaleString() : 'N/A'}
                            </td>
                            <td className="py-2.5 px-3 align-top">
                              <div className="font-semibold text-gray-900">{entry.actor_name || entry.user_id}</div>
                              <div className="font-mono text-[10px] text-gray-500">
                                {String(entry.user_id || 'SYSTEM').slice(0, 14)} · {entry.actor_role}
                              </div>
                            </td>
                            <td className="py-2.5 px-3 align-top">
                              <Badge variant="outline" className="text-[10px] uppercase bg-purple-50 text-purple-900 border-purple-200 whitespace-nowrap">
                                {entry.action_label || String(entry.action || '').replace(/_/g, ' ')}
                              </Badge>
                              {entry.curriculum_code && (
                                <div className="font-mono text-[10px] text-maroon font-bold mt-1">
                                  {entry.curriculum_code}
                                </div>
                              )}
                            </td>
                            <td className="py-2.5 px-3 align-top">
                              <div className="font-medium text-gray-900">{entry.applicant_name || 'N/A'}</div>
                              <div className="text-[11px] text-gray-600">{entry.certificate_title || entry.certificate_reference || '—'}</div>
                              {entry.credential_id && (
                                <div className="font-mono text-[10px] text-gray-400">{entry.credential_id}</div>
                              )}
                            </td>
                            <td className="py-2.5 px-3 text-center align-top">
                              {entry.cvs_score !== null && entry.cvs_score !== undefined ? (
                                <Badge className="bg-blue-100 text-blue-900 font-mono text-[10px]">
                                  {Number(entry.cvs_score).toFixed(0)}/100
                                </Badge>
                              ) : (
                                <span className="text-gray-400">—</span>
                              )}
                            </td>
                            <td className="py-2.5 px-3 align-top max-w-md">
                              <div className="text-gray-800 leading-snug">{entry.rationale}</div>
                              {entry.action === 'evaluator_override' && entry.previous_state?.curriculum_code && (
                                <div className="text-[10px] font-mono text-blue-700 mt-1">
                                  Override: {entry.previous_state.curriculum_code} &rarr; {entry.new_state?.curriculum_code || entry.curriculum_code}
                                </div>
                              )}
                              <div className="text-[10px] font-mono text-gray-400 mt-1 flex items-center gap-2">
                                <span>SHA256: {String(entry.entry_hash || '').slice(0, 16)}...</span>
                                {entry.hash_verified !== false && (
                                  <span className="text-emerald-600 font-sans font-semibold">✓ Verified</span>
                                )}
                              </div>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </Card>
            </div>
          </TabsContent>
        </Tabs>
      </div>
    </div>
  );
};

export default AdminDashboard;
