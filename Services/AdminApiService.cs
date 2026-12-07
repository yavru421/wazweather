using System.Net.Http.Headers;
using System.Net.Http.Json;
using WaZWeather.Models;

namespace WaZWeather.Services;

public sealed class AdminApiService
{
    private readonly HttpClient _http;
    private string? _bearerSecret; // Strictly in-memory; never persisted to localStorage

    public bool HasBearerSecret => !string.IsNullOrEmpty(_bearerSecret);

    public AdminApiService(HttpClient http)
    {
        _http = http;
    }

    public void SetBearerSecret(string? secret)
    {
        _bearerSecret = string.IsNullOrWhiteSpace(secret) ? null : secret.Trim();
    }

    public void ClearBearerSecret()
    {
        _bearerSecret = null;
    }

    private HttpRequestMessage CreateRequest(HttpMethod method, string uri, object? body = null)
    {
        var req = new HttpRequestMessage(method, uri);
        if (!string.IsNullOrEmpty(_bearerSecret))
        {
            req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _bearerSecret);
        }
        if (body is not null)
        {
            req.Content = JsonContent.Create(body);
        }
        return req;
    }

    private async Task<(bool Ok, T? Data, string? Error, int Status)> SendJsonAsync<T>(HttpMethod method, string uri, object? body = null)
    {
        try
        {
            using var req = CreateRequest(method, uri, body);
            using var resp = await _http.SendAsync(req);
            var status = (int)resp.StatusCode;
            T? data = default;
            try
            {
                data = await resp.Content.ReadFromJsonAsync<T>();
            }
            catch { }

            if (!resp.IsSuccessStatusCode)
            {
                string? err = null;
                if (data is AdminOverviewResponse ov) err = ov.Error;
                else if (data is ApiActionResponse act) err = act.Error;
                else if (data is AdminPushResult pr) err = pr.Error;
                else if (data is AdminCronRunResult cr) err = cr.Error;
                else if (data is AdminPruneResult pru) err = pru.Error;
                return (false, data, err ?? $"HTTP {status}", status);
            }
            return (true, data, null, status);
        }
        catch (Exception ex)
        {
            return (false, default, ex.Message, 0);
        }
    }

    public Task<(bool Ok, AdminOverviewResponse? Data, string? Error, int Status)> GetOverviewAsync() =>
        SendJsonAsync<AdminOverviewResponse>(HttpMethod.Get, "/api/admin/overview");

    public Task<(bool Ok, AdminUsersResponse? Data, string? Error, int Status)> GetUsersAsync(string? query = null)
    {
        var url = string.IsNullOrWhiteSpace(query)
            ? "/api/admin/users"
            : $"/api/admin/users?q={Uri.EscapeDataString(query.Trim())}";
        return SendJsonAsync<AdminUsersResponse>(HttpMethod.Get, url);
    }

    public Task<(bool Ok, ApiActionResponse? Data, string? Error, int Status)> CreateUserAsync(string email, string displayName, string password, string role) =>
        SendJsonAsync<ApiActionResponse>(HttpMethod.Post, "/api/admin/users", new { email, displayName, password, role });

    public Task<(bool Ok, ApiActionResponse? Data, string? Error, int Status)> UpdateUserAsync(string userId, string? role = null, bool? isDisabled = null, bool? unlock = null) =>
        SendJsonAsync<ApiActionResponse>(HttpMethod.Patch, $"/api/admin/users/{userId}", new { role, isDisabled, unlock });

    public Task<(bool Ok, ApiActionResponse? Data, string? Error, int Status)> ResetUserPasswordAsync(string userId, string newPassword) =>
        SendJsonAsync<ApiActionResponse>(HttpMethod.Post, $"/api/admin/users/{userId}/reset-password", new { newPassword });

    public Task<(bool Ok, ApiActionResponse? Data, string? Error, int Status)> RevokeUserSessionsAsync(string userId) =>
        SendJsonAsync<ApiActionResponse>(HttpMethod.Post, $"/api/admin/users/{userId}/revoke-sessions");

    public Task<(bool Ok, ApiActionResponse? Data, string? Error, int Status)> DeleteUserAsync(string userId) =>
        SendJsonAsync<ApiActionResponse>(HttpMethod.Delete, $"/api/admin/users/{userId}");

    public Task<(bool Ok, AdminSessionsResponse? Data, string? Error, int Status)> GetSessionsAsync() =>
        SendJsonAsync<AdminSessionsResponse>(HttpMethod.Get, "/api/admin/sessions");

    public Task<(bool Ok, ApiActionResponse? Data, string? Error, int Status)> RevokeSessionAsync(string sessionId) =>
        SendJsonAsync<ApiActionResponse>(HttpMethod.Delete, $"/api/admin/sessions/{sessionId}");

    public Task<(bool Ok, AdminSubscriptionsResponse? Data, string? Error, int Status)> GetSubscriptionsAsync() =>
        SendJsonAsync<AdminSubscriptionsResponse>(HttpMethod.Get, "/api/admin/subscriptions");

    public Task<(bool Ok, AdminPushResult? Data, string? Error, int Status)> BroadcastPushAsync(string title, string message, string channel, string link = "/") =>
        SendJsonAsync<AdminPushResult>(HttpMethod.Post, "/api/admin/push", new { title, message, channel, link });

    public Task<(bool Ok, AdminCronRunResult? Data, string? Error, int Status)> RunCronAsync(bool dryRun) =>
        SendJsonAsync<AdminCronRunResult>(HttpMethod.Post, "/api/admin/cron/run", new { dryRun });

    public Task<(bool Ok, AdminPruneResult? Data, string? Error, int Status)> PruneAsync(int analyticsDays, int notificationDays, int auditDays, bool dryRun) =>
        SendJsonAsync<AdminPruneResult>(HttpMethod.Post, "/api/admin/prune", new { analyticsDays, notificationDays, auditDays, dryRun });

    public Task<(bool Ok, AdminSpotterResponse? Data, string? Error, int Status)> GetSpottersAsync() =>
        SendJsonAsync<AdminSpotterResponse>(HttpMethod.Get, "/api/admin/spotter");

    public Task<(bool Ok, ApiActionResponse? Data, string? Error, int Status)> DeleteSpotterAsync(string id) =>
        SendJsonAsync<ApiActionResponse>(HttpMethod.Delete, $"/api/admin/spotter/{Uri.EscapeDataString(id)}");

    public Task<(bool Ok, AdminSpotterClearResponse? Data, string? Error, int Status)> ClearAllSpottersAsync() =>
        SendJsonAsync<AdminSpotterClearResponse>(HttpMethod.Post, "/api/admin/spotter/clear");
}
