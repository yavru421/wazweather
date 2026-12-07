using System.Text.Json.Serialization;

namespace WaZWeather.Models;

public sealed class AdminOverviewResponse
{
    public AdminActorInfo? Actor { get; set; }
    public AdminRuntimeInfo? Runtime { get; set; }
    public AdminCounts Counts { get; set; } = new();
    public AdminCronState CronState { get; set; } = new();
    public List<AdminFddRow> FddRecent { get; set; } = new();
    public AdminAnalyticsSummary AnalyticsSummary { get; set; } = new();
    public List<AdminNotificationRow> RecentNotifications { get; set; } = new();
    public List<AdminAuditRow> RecentAuditLog { get; set; } = new();
    public string? Error { get; set; }
}

public sealed class AdminActorInfo
{
    public string Type { get; set; } = "";
    public string Email { get; set; } = "";
}

public sealed class AdminRuntimeInfo
{
    public string WorkerVersion { get; set; } = "";
    public string Timestamp { get; set; } = "";
    public AdminSecretsStatus SecretsConfigured { get; set; } = new();
}

public sealed class AdminSecretsStatus
{
    public bool SessionSecret { get; set; }
    public bool AdminSecret { get; set; }
    public bool CronSecret { get; set; }
    public bool IpSalt { get; set; }
    public bool VapidPublic { get; set; }
    public bool VapidPrivate { get; set; }
}

public sealed class AdminCounts
{
    public int Users { get; set; }
    public int ActiveAdmins { get; set; }
    public int DisabledUsers { get; set; }
    public int LockedUsers { get; set; }
    public int ActiveSessions { get; set; }
    public int SavedLocations { get; set; }
    public int Subscriptions { get; set; }
    public int Notifications { get; set; }
    public int DailyFdd { get; set; }
    public int AnalyticsTotal { get; set; }
    public int Analytics24h { get; set; }
    public int AuthEvents24h { get; set; }
    public int AuthFailures24h { get; set; }
}

public sealed class AdminCronState
{
    public string? LastRunAt { get; set; }
    public string? LastRunStatus { get; set; }
    public int? LastRunMs { get; set; }
    public string? LastFddDate { get; set; }
    public string? DailyForecastSentDate { get; set; }
    public string? LastHighWindDate { get; set; }
    public string? LastHighRiverDate { get; set; }
    public string? AiBudgetDate { get; set; }
    public int AiCallsToday { get; set; }
    public int MaxDailyAiCalls { get; set; } = 25;
    public int TrackedNwsAlertIds { get; set; }
}

public sealed class AdminFddRow
{
    [JsonPropertyName("obs_date")] public string ObsDate { get; set; } = "";
    [JsonPropertyName("mean_temp_f")] public double MeanTempF { get; set; }
    [JsonPropertyName("fdd_delta")] public double FddDelta { get; set; }
    [JsonPropertyName("cumulative_fdd")] public double CumulativeFdd { get; set; }
    [JsonPropertyName("updated_at")] public string UpdatedAt { get; set; } = "";
}

public sealed class AdminAnalyticsSummary
{
    public int Loads24h { get; set; }
    public int PwaLoads24h { get; set; }
    public int UniqueVisitors24h { get; set; }
    public double? AvgLatencyMs { get; set; }
    public double? AvgTtfbMs { get; set; }
    public double? AvgFcpMs { get; set; }
    public List<AdminRegionStat> TopRegions7d { get; set; } = new();
    public List<AdminEventStat> Events7d { get; set; } = new();
}

public sealed class AdminRegionStat
{
    public string City { get; set; } = "";
    public string Region { get; set; } = "";
    public string Country { get; set; } = "";
    public int Hits { get; set; }
}

public sealed class AdminEventStat
{
    [JsonPropertyName("event_type")] public string EventType { get; set; } = "";
    public int Hits { get; set; }
}

public sealed class AdminNotificationRow
{
    public int Id { get; set; }
    public string Title { get; set; } = "";
    public string Message { get; set; } = "";
    public string? Link { get; set; }
    public long Timestamp { get; set; }
}

public sealed class AdminAuditRow
{
    public int Id { get; set; }
    public string Timestamp { get; set; } = "";
    [JsonPropertyName("event_type")] public string EventType { get; set; } = "";
    [JsonPropertyName("actor_email")] public string? ActorEmail { get; set; }
    [JsonPropertyName("actor_type")] public string ActorType { get; set; } = "";
    [JsonPropertyName("target_email")] public string? TargetEmail { get; set; }
    [JsonPropertyName("ip_hash")] public string? IpHash { get; set; }
    public int Success { get; set; }
    public string? Detail { get; set; }
}

public sealed class AdminUsersResponse
{
    public List<AdminUserRow> Users { get; set; } = new();
    public string? Error { get; set; }
}

public sealed class AdminUserRow
{
    public string Id { get; set; } = "";
    public string Email { get; set; } = "";
    public string DisplayName { get; set; } = "";
    public string Role { get; set; } = "user";
    public bool IsDisabled { get; set; }
    public int FailedLoginAttempts { get; set; }
    public string? LockedUntil { get; set; }
    public string? LastLoginAt { get; set; }
    public string CreatedAt { get; set; } = "";
    public string? PasswordUpdatedAt { get; set; }
    public int ActiveSessions { get; set; }
    public int SavedLocationsCount { get; set; }
}

public sealed class AdminSessionsResponse
{
    public List<AdminSessionRow> Sessions { get; set; } = new();
    public string? Error { get; set; }
}

public sealed class AdminSessionRow
{
    public string Id { get; set; } = "";
    public string UserId { get; set; } = "";
    public string Email { get; set; } = "";
    public string DisplayName { get; set; } = "";
    public string Role { get; set; } = "user";
    public string UserAgent { get; set; } = "";
    public string IpHash { get; set; } = "";
    public string City { get; set; } = "";
    public string Region { get; set; } = "";
    public string CreatedAt { get; set; } = "";
    public string LastSeenAt { get; set; } = "";
    public string ExpiresAt { get; set; } = "";
    public bool IsCurrent { get; set; }
}

public sealed class AdminSubscriptionsResponse
{
    public List<AdminSubscriptionRow> Subscriptions { get; set; } = new();
    public string? Error { get; set; }
}

public sealed class AdminSubscriptionRow
{
    public string EndpointHash { get; set; } = "";
    public string ProviderHost { get; set; } = "";
    public bool Weather { get; set; }
    public bool River { get; set; }
    public bool Aqi { get; set; }
    public string CreatedAt { get; set; } = "";
}

public sealed class AdminPushResult
{
    public bool Ok { get; set; }
    public string? Channel { get; set; }
    public int Sent { get; set; }
    public int TotalTargeted { get; set; }
    public int PrunedGone { get; set; }
    public int? NotificationId { get; set; }
    public string? Error { get; set; }
}

public sealed class AdminCronRunResult
{
    public bool Ok { get; set; }
    public bool DryRun { get; set; }
    public string StartedAt { get; set; } = "";
    public int DurationMs { get; set; }
    public AdminCronConditions? Conditions { get; set; }
    public AdminCronFddInfo? Fdd { get; set; }
    public List<AdminCronDecision> Decisions { get; set; } = new();
    public AdminAiBudgetInfo? AiBudget { get; set; }
    public string? Error { get; set; }
}

public sealed class AdminCronConditions
{
    public string ObsTime { get; set; } = "";
    public double? TempF { get; set; }
    public double? GustMph { get; set; }
    public double? PrecipIn { get; set; }
    public double? HighF { get; set; }
    public double? LowF { get; set; }
    public int? RiverCfs { get; set; }
    public double? RiverStageFt { get; set; }
    public int ActiveNwsCount { get; set; }
}

public sealed class AdminCronFddInfo
{
    public string? ObsDate { get; set; }
    public double? MeanTempF { get; set; }
    public double? FddDelta { get; set; }
    public double? CumulativeFdd { get; set; }
    public string Action { get; set; } = "";
}

public sealed class AdminCronDecision
{
    public string Rule { get; set; } = "";
    public string Status { get; set; } = "";
    public string Detail { get; set; } = "";
}

public sealed class AdminAiBudgetInfo
{
    public string Date { get; set; } = "";
    public int Used { get; set; }
    public int Max { get; set; }
}

public sealed class AdminPruneResult
{
    public bool Ok { get; set; }
    public bool DryRun { get; set; }
    public AdminPruneCounts? WouldDelete { get; set; }
    public AdminPruneCounts? Deleted { get; set; }
    public string? Error { get; set; }
}

public sealed class AdminPruneCounts
{
    public int Analytics { get; set; }
    public int Notifications { get; set; }
    [JsonPropertyName("audit_log")] public int AuditLogSnake { get; set; }
    public int AuditLog { get; set; }
    public int Sessions { get; set; }
    [JsonPropertyName("rate_limits")] public int RateLimitsSnake { get; set; }
    public int RateLimits { get; set; }
    [JsonPropertyName("bundle_cache")] public int BundleCacheSnake { get; set; }
    public int BundleCache { get; set; }
}

public sealed class AdminSpotterResponse
{
    public List<SpotterReportDto> Reports { get; set; } = new();
    public int ConnectedClients { get; set; }
    public string? Error { get; set; }
}

public sealed class AdminSpotterClearResponse
{
    public bool Ok { get; set; }
    public int ClearedCount { get; set; }
    public string? Error { get; set; }
}
