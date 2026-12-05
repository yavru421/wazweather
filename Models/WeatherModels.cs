using System.Text.Json;
using System.Text.Json.Serialization;

namespace WaZWeather.Models;

public sealed class WeatherBundleResponse
{
    public string GeneratedAt { get; set; } = "";
    public double Lat { get; set; }
    public double Lon { get; set; }
    public OpenMeteoPayload? Weather { get; set; }
    public AirQualityInfo? AirQuality { get; set; }
    public UsgsHydrology? Usgs { get; set; }
    public FddInfo? Fdd { get; set; }
    public List<NwsAlert> Alerts { get; set; } = new();
    public JsonElement? SbwGeoJson { get; set; }
    public JsonElement? LsrGeoJson { get; set; }
}

public sealed class OpenMeteoPayload
{
    public CurrentWeather? Current { get; set; }
    [JsonPropertyName("minutely_15")]
    public Minutely15Series? Minutely15 { get; set; }
    public HourlySeries? Hourly { get; set; }
    public DailySeries? Daily { get; set; }
}

public sealed class CurrentWeather
{
    public string Time { get; set; } = "";
    [JsonPropertyName("temperature_2m")] public double Temperature2m { get; set; }
    [JsonPropertyName("apparent_temperature")] public double ApparentTemperature { get; set; }
    [JsonPropertyName("relative_humidity_2m")] public double RelativeHumidity2m { get; set; }
    [JsonPropertyName("dew_point_2m")] public double DewPoint2m { get; set; }
    [JsonPropertyName("precipitation")] public double Precipitation { get; set; }
    [JsonPropertyName("rain")] public double Rain { get; set; }
    [JsonPropertyName("snowfall")] public double Snowfall { get; set; }
    [JsonPropertyName("weather_code")] public int WeatherCode { get; set; }
    [JsonPropertyName("cloud_cover")] public double CloudCover { get; set; }
    [JsonPropertyName("pressure_msl")] public double PressureMsl { get; set; }
    [JsonPropertyName("wind_speed_10m")] public double WindSpeed10m { get; set; }
    [JsonPropertyName("wind_direction_10m")] public double WindDirection10m { get; set; }
    [JsonPropertyName("wind_gusts_10m")] public double WindGusts10m { get; set; }
}

public sealed class Minutely15Series
{
    public List<string> Time { get; set; } = new();
    public List<double> Precipitation { get; set; } = new();
    public List<double> Rain { get; set; } = new();
    public List<double> Snowfall { get; set; } = new();
    [JsonPropertyName("temperature_2m")] public List<double> Temperature2m { get; set; } = new();
    [JsonPropertyName("dew_point_2m")] public List<double> DewPoint2m { get; set; } = new();
    [JsonPropertyName("wind_gusts_10m")] public List<double> WindGusts10m { get; set; } = new();
}

public sealed class HourlySeries
{
    public List<string> Time { get; set; } = new();
    [JsonPropertyName("temperature_2m")] public List<double> Temperature2m { get; set; } = new();
    [JsonPropertyName("apparent_temperature")] public List<double> ApparentTemperature { get; set; } = new();
    [JsonPropertyName("relative_humidity_2m")] public List<double> RelativeHumidity2m { get; set; } = new();
    [JsonPropertyName("dew_point_2m")] public List<double> DewPoint2m { get; set; } = new();
    [JsonPropertyName("precipitation_probability")] public List<double> PrecipitationProbability { get; set; } = new();
    public List<double> Precipitation { get; set; } = new();
    public List<double> Snowfall { get; set; } = new();
    [JsonPropertyName("weather_code")] public List<int> WeatherCode { get; set; } = new();
    [JsonPropertyName("pressure_msl")] public List<double> PressureMsl { get; set; } = new();
    [JsonPropertyName("cloud_cover")] public List<double> CloudCover { get; set; } = new();
    [JsonPropertyName("wind_speed_10m")] public List<double> WindSpeed10m { get; set; } = new();
    [JsonPropertyName("wind_direction_10m")] public List<double> WindDirection10m { get; set; } = new();
    [JsonPropertyName("wind_gusts_10m")] public List<double> WindGusts10m { get; set; } = new();
    [JsonPropertyName("uv_index")] public List<double> UvIndex { get; set; } = new();
}

public sealed class DailySeries
{
    public List<string> Time { get; set; } = new();
    [JsonPropertyName("weather_code")] public List<int> WeatherCode { get; set; } = new();
    [JsonPropertyName("temperature_2m_max")] public List<double> TempMax { get; set; } = new();
    [JsonPropertyName("temperature_2m_min")] public List<double> TempMin { get; set; } = new();
    public List<string> Sunrise { get; set; } = new();
    public List<string> Sunset { get; set; } = new();
    [JsonPropertyName("uv_index_max")] public List<double> UvMax { get; set; } = new();
    [JsonPropertyName("precipitation_sum")] public List<double> PrecipSum { get; set; } = new();
    [JsonPropertyName("snowfall_sum")] public List<double> SnowfallSum { get; set; } = new();
    [JsonPropertyName("precipitation_probability_max")] public List<double> PrecipProbMax { get; set; } = new();
    [JsonPropertyName("wind_gusts_10m_max")] public List<double> WindGustsMax { get; set; } = new();
}

public sealed class AirQualityInfo
{
    public double? UsAqi { get; set; }
    public double? Pm25 { get; set; }
}

public sealed class UsgsHydrology
{
    public string SiteId { get; set; } = "05400760";
    public string SiteName { get; set; } = "Wisconsin River at Wisconsin Rapids, WI";
    public int? CurrentCfs { get; set; }
    public double? CurrentStageFt { get; set; }
    public int? Delta6hCfs { get; set; }
    public string? UpdatedAt { get; set; }
    public List<UsgsPoint> Series { get; set; } = new();
}

public sealed class UsgsPoint
{
    public string Time { get; set; } = "";
    public int Cfs { get; set; }
}

public sealed class FddInfo
{
    public string? ObsDate { get; set; }
    public double CumulativeFdd { get; set; }
    public double LastDelta { get; set; }
}

public sealed class NwsAlert
{
    public string Id { get; set; } = "";
    public string Event { get; set; } = "";
    public string Severity { get; set; } = "";
    public string Headline { get; set; } = "";
    public string Description { get; set; } = "";
    public string? Expires { get; set; }
}

public sealed class RainVectorResult
{
    public bool RainImminent { get; set; }
    public int? EtaMinutes { get; set; }
    public int Intensity { get; set; } // 0=none, 1=light/mod, 2=heavy
    public double SpeedMph { get; set; }
    public string Bearing { get; set; } = "";
    public double DistanceMiles { get; set; }
    public string Headline { get; set; } = "Dry · Radar Clear Nearby";
    public string Subtext { get; set; } = "IEM NEXRAD optical flow · Tap map to drop ETA pin";
}

public sealed class UserProfile
{
    public string Id { get; set; } = "";
    public string Email { get; set; } = "";
    public string DisplayName { get; set; } = "";
    public string Role { get; set; } = "user";
    public bool GpsAutoMode { get; set; }
    public string TempUnits { get; set; } = "F";
    public string DefaultRadarLayer { get; set; } = "radar";
    public string? LastLoginAt { get; set; }
    public string? CreatedAt { get; set; }
}

public sealed class SavedLocation
{
    public string Id { get; set; } = "";
    public string Label { get; set; } = "";
    [JsonPropertyName("city_name")] public string CityName { get; set; } = "";
    [JsonPropertyName("zip_code")] public string? ZipCode { get; set; }
    public double Lat { get; set; }
    public double Lon { get; set; }
    [JsonPropertyName("is_default")] public int IsDefault { get; set; }
}

public sealed class AuthMeResponse
{
    public bool Authenticated { get; set; }
    public UserProfile? User { get; set; }
    public string? SessionId { get; set; }
    public List<SavedLocation> Locations { get; set; } = new();
    public string? Error { get; set; }
}

public sealed class ApiActionResponse
{
    public bool Ok { get; set; }
    public string? Error { get; set; }
    public int? RevokedCount { get; set; }
    public int? RevokedPriorSessions { get; set; }
}

public sealed class LocationsResponse
{
    public string? Id { get; set; }
    public List<SavedLocation> Locations { get; set; } = new();
    public string? Error { get; set; }
}

public sealed class GeocodeResponse
{
    public List<GeocodeResult> Results { get; set; } = new();
}

public sealed class GeocodeResult
{
    public string Name { get; set; } = "";
    public string Admin1 { get; set; } = "";
    public string CountryCode { get; set; } = "US";
    public List<string> Postcodes { get; set; } = new();
    public double Lat { get; set; }
    public double Lon { get; set; }
}

public sealed record TradeVerdict(string Title, string Icon, string Status, string BadgeClass, string Summary);

public sealed record LakeIntelVerdict(
    string RiverStatus,
    string RiverBadgeClass,
    double ChopFeet,
    string ChopNote,
    double BiteScore,
    string BiteNote,
    double PressureDelta3h,
    string IceStatus
);
