import React, { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { Navbar } from '../components/Navbar';
import { Card } from '../components/ui/card';
import { Badge } from '../components/ui/badge';
import { Button } from '../components/ui/button';
import { Input } from '../components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import { applicationApi, dashboardApi, programApi, adminQaApi, rubricApi } from '../lib/api';
import {
  Users, FileText, GraduationCap, BookOpen, Loader2, BarChart, Scale,
  ShieldCheck, Download, Search, RefreshCw, CheckCircle2, AlertTriangle, Lock
} from 'lucide-react';
import { toast } from 'sonner';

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
  const [programs, setPrograms] = useState([]);
  const [rubricProgramId, setRubricProgramId] = useState('');
  const [rubricConfig, setRubricConfig] = useState(null);
  const [rubricSaving, setRubricSaving] = useState(false);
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

  useEffect(() => {
    loadData();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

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
      setPrograms(programsResp.data || []);
      if (programsResp.data.length > 0) {
        setRubricProgramId(previousId => previousId || programsResp.data[0].id);
        const curr = await programApi.curriculum(programsResp.data[0].id);
        setCurriculum(curr.data);
      }
    } catch (err) {
      toast.error('Failed to load admin data');
    }
    setLoading(false);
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

  useEffect(() => {
    if (!rubricProgramId) return;
    rubricApi.getConfiguration(rubricProgramId)
      .then(response => setRubricConfig(response.data))
      .catch(() => toast.error('Failed to load mock rubric settings'));
  }, [rubricProgramId]);

  const handleSaveRubric = async () => {
    if (!rubricConfig) return;
    const total = rubricConfig.transcript_weight
      + rubricConfig.work_experience_weight
      + rubricConfig.certificate_weight;
    if (total !== 100) {
      toast.error('Rubric weights must total 100%');
      return;
    }

    setRubricSaving(true);
    try {
      const response = await rubricApi.updateConfiguration(rubricProgramId, {
        transcript_weight: rubricConfig.transcript_weight,
        work_experience_weight: rubricConfig.work_experience_weight,
        certificate_weight: rubricConfig.certificate_weight,
      });
      setRubricConfig(response.data);
      toast.success('Mock rubric weights saved');
    } catch (err) {
      toast.error(err.response?.data?.non_field_errors?.[0] || 'Failed to save mock rubric');
    } finally {
      setRubricSaving(false);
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
            <TabsTrigger value="rubric" data-testid="admin-tab-rubric">Mock Rubric</TabsTrigger>
            <TabsTrigger value="users" data-testid="admin-tab-users">Users</TabsTrigger>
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
            <Card className="p-5 border-gray-200">
              <div className="flex items-start gap-3 mb-5">
                <Scale className="w-6 h-6 text-maroon mt-1" />
                <div>
                  <h2 className="font-serif font-semibold text-xl">Mock Rubric Weights</h2>
                  <p className="text-sm text-amber-800 mt-1">
                    Prototype only. These weights are not official criteria and do not determine application decisions.
                  </p>
                </div>
              </div>

              <label className="block text-sm font-medium mb-1" htmlFor="rubric-program">
                Program
              </label>
              <select
                id="rubric-program"
                className="h-9 w-full max-w-sm rounded-md border border-gray-300 bg-white px-3 text-sm"
                value={rubricProgramId}
                onChange={event => setRubricProgramId(event.target.value)}
              >
                {programs.map(program => (
                  <option key={program.id} value={program.id}>{program.code} - {program.name}</option>
                ))}
              </select>

              {rubricConfig && (
                <>
                  <div className="mt-5 space-y-4 max-w-2xl">
                    {[
                      ['transcript_weight', 'Transcript-to-curriculum equivalency'],
                      ['work_experience_weight', 'Relevant work experience'],
                      ['certificate_weight', 'Training or industry certificates'],
                    ].map(([field, label]) => (
                      <div key={field} className="grid grid-cols-1 sm:grid-cols-[1fr_120px] items-center gap-2">
                        <label htmlFor={`rubric-${field}`} className="text-sm text-gray-700">{label}</label>
                        <div className="relative">
                          <input
                            id={`rubric-${field}`}
                            type="number"
                            min="0"
                            max="100"
                            step="1"
                            className="h-9 w-full rounded-md border border-gray-300 bg-white px-3 pr-8 text-sm"
                            value={rubricConfig[field]}
                            onChange={event => setRubricConfig(previous => ({
                              ...previous,
                              [field]: Number(event.target.value),
                            }))}
                          />
                          <span className="absolute right-3 top-2 text-sm text-gray-500">%</span>
                        </div>
                      </div>
                    ))}
                    <p className={`text-sm font-medium ${
                      rubricConfig.transcript_weight + rubricConfig.work_experience_weight + rubricConfig.certificate_weight === 100
                        ? 'text-green-700'
                        : 'text-red-700'
                    }`}>
                      Total: {rubricConfig.transcript_weight + rubricConfig.work_experience_weight + rubricConfig.certificate_weight}%
                    </p>
                  </div>
                  <Button
                    className="mt-4 bg-maroon text-white hover:bg-maroon/90"
                    onClick={handleSaveRubric}
                    disabled={rubricSaving || !rubricProgramId}
                  >
                    {rubricSaving && <Loader2 className="w-4 h-4 mr-2 animate-spin" />}
                    Save mock weights
                  </Button>
                  {rubricConfig.updated_at && (
                    <p className="text-xs text-gray-500 mt-3">
                      Last updated {new Date(rubricConfig.updated_at).toLocaleString()}
                    </p>
                  )}
                </>
              )}
            </Card>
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
