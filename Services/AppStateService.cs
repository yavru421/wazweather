using System.Net.Http.Json;
using Microsoft.JSInterop;
using WaZWeather.Models;

namespace WaZWeather.Services;

public sealed class AppStateService
{
    private readonly HttpClient _http;
    private readonly IJSRuntime _js;

    public const double DefaultLat = 44.3936;
    public const double DefaultLon = -89.8173;

    public double ActiveLat { get; private set; } = DefaultLat;
    public double ActiveLon { get; private set; } = DefaultLon;
    public string ActiveLabel { get; private set; } = "Lake Wazeecha";
    public string ActiveSubLabel { get; private set; } = "54494 · WI Rapids";
    public string TempUnits { get; private set; } = "F";
    public bool GpsAutoMode { get; private set; }
    public string ActiveRadarLayer { get; private set; } = "radar";

    public UserProfile? CurrentUser { get; private set; }
    public List<SavedLocation> SavedLocations { get; private set; } = new();
    public WeatherBundleResponse? Bundle { get; private set; }
    public RainVectorResult RainVector { get; private set; } = new();
    public bool IsLoadingBundle { get; private set; }
    public string? StatusMessage { get; private set; }

    public event Action? OnChange;

    public AppStateService(HttpClient http, IJSRuntime js)
    {
        _http = http;
        _js = js;
    }

    private void Notify() => OnChange?.Invoke();

    public async Task InitializeAsync()
    {
        // 1. Load local fallback prefs first for instant paint
        try
        {
            var savedUnits = await _js.InvokeAsync<string?>("localStorage.getItem", "waz_units");
            if (savedUnits is "F" or "C") TempUnits = savedUnits;

            var savedGps = await _js.InvokeAsync<string?>("localStorage.getItem", "waz_gps_auto");
            if (savedGps == "1") GpsAutoMode = true;

            var savedLocJson = await _js.InvokeAsync<string?>("localStorage.getItem", "waz_active_loc");
            if (!string.IsNullOrWhiteSpace(savedLocJson))
            {
                var loc = System.Text.Json.JsonSerializer.Deserialize<SavedLocation>(savedLocJson);
                if (loc is not null && loc.Lat != 0)
                {
                    ActiveLat = loc.Lat;
                    ActiveLon = loc.Lon;
                    ActiveLabel = string.IsNullOrWhiteSpace(loc.Label) ? loc.CityName : loc.Label;
                    ActiveSubLabel = loc.CityName;
                }
            }
        }
        catch { /* ignore localStorage errors */ }

        // 2. Check authenticated D1 session cookie
        await RefreshAuthAsync();

        // 3. Fetch live bundle for active location
        await LoadBundleAsync();
    }

    public async Task RefreshAuthAsync()
    {
        try
        {
            var me = await _http.GetFromJsonAsync<AuthMeResponse>("/api/auth/me");
            if (me is { Authenticated: true, User: not null })
            {
                CurrentUser = me.User;
                SavedLocations = me.Locations ?? new();
                TempUnits = me.User.TempUnits is "C" ? "C" : "F";
                GpsAutoMode = me.User.GpsAutoMode;
                ActiveRadarLayer = me.User.DefaultRadarLayer;

                var def = SavedLocations.FirstOrDefault(l => l.IsDefault == 1) ?? SavedLocations.FirstOrDefault();
                if (def is not null && !GpsAutoMode)
                {
                    ActiveLat = def.Lat;
                    ActiveLon = def.Lon;
                    ActiveLabel = def.Label;
                    ActiveSubLabel = def.CityName;
                }
            }
            else
            {
                CurrentUser = null;
                SavedLocations = new();
            }
        }
        catch { /* offline guest mode */ }
        Notify();
    }

    public async Task LoadBundleAsync()
    {
        IsLoadingBundle = true;
        Notify();
        try
        {
            Bundle = await _http.GetFromJsonAsync<WeatherBundleResponse>(
                $"/api/bundle?lat={ActiveLat:F4}&lon={ActiveLon:F4}");
        }
        catch (Exception ex)
        {
            StatusMessage = $"Feed refresh failed: {ex.Message}";
        }
        finally
        {
            IsLoadingBundle = false;
            Notify();
        }
    }

    public async Task SetLocationAsync(double lat, double lon, string label, string subLabel)
    {
        ActiveLat = lat;
        ActiveLon = lon;
        ActiveLabel = label;
        ActiveSubLabel = subLabel;

        try
        {
            var json = System.Text.Json.JsonSerializer.Serialize(new SavedLocation
            {
                Label = label,
                CityName = subLabel,
                Lat = lat,
                Lon = lon
            });
            await _js.InvokeVoidAsync("localStorage.setItem", "waz_active_loc", json);
        }
        catch { }

        Notify();
        await LoadBundleAsync();
    }

    public void UpdateRainVector(RainVectorResult vec)
    {
        RainVector = vec;
        Notify();
    }

    public async Task ToggleUnitsAsync()
    {
        TempUnits = TempUnits == "F" ? "C" : "F";
        try { await _js.InvokeVoidAsync("localStorage.setItem", "waz_units", TempUnits); } catch { }
        if (CurrentUser is not null)
        {
            await SavePreferencesAsync();
        }
        Notify();
    }

    public async Task SetGpsAutoModeAsync(bool enabled)
    {
        GpsAutoMode = enabled;
        try { await _js.InvokeVoidAsync("localStorage.setItem", "waz_gps_auto", enabled ? "1" : "0"); } catch { }
        if (CurrentUser is not null)
        {
            await SavePreferencesAsync();
        }
        Notify();
    }

    public async Task SavePreferencesAsync()
    {
        if (CurrentUser is null) return;
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Patch, "/api/auth/preferences")
            {
                Content = JsonContent.Create(new
                {
                    gpsAutoMode = GpsAutoMode,
                    tempUnits = TempUnits,
                    defaultRadarLayer = ActiveRadarLayer
                })
            };
            await _http.SendAsync(req);
        }
        catch { }
    }

    public async Task<(bool Ok, string? Error)> RegisterAsync(string email, string displayName, string password)
    {
        var resp = await _http.PostAsJsonAsync("/api/auth/register", new { email, displayName, password });
        var data = await resp.Content.ReadFromJsonAsync<AuthMeResponse>();
        if (!resp.IsSuccessStatusCode || data is not { Authenticated: true, User: not null })
        {
            return (false, data?.Error ?? "Registration failed.");
        }
        CurrentUser = data.User;
        SavedLocations = data.Locations ?? new();
        Notify();
        return (true, null);
    }

    public async Task<(bool Ok, string? Error)> LoginAsync(string email, string password)
    {
        var resp = await _http.PostAsJsonAsync("/api/auth/login", new { email, password });
        var data = await resp.Content.ReadFromJsonAsync<AuthMeResponse>();
        if (!resp.IsSuccessStatusCode || data is not { Authenticated: true, User: not null })
        {
            return (false, data?.Error ?? "Invalid email or password.");
        }
        CurrentUser = data.User;
        SavedLocations = data.Locations ?? new();
        TempUnits = data.User.TempUnits is "C" ? "C" : "F";
        GpsAutoMode = data.User.GpsAutoMode;
        Notify();
        return (true, null);
    }

    public async Task LogoutAsync()
    {
        try { await _http.PostAsync("/api/auth/logout", null); } catch { }
        CurrentUser = null;
        SavedLocations = new();
        Notify();
    }

    public async Task<(bool Ok, string? Error)> LogoutAllAsync()
    {
        try
        {
            var resp = await _http.PostAsync("/api/auth/logout-all", null);
            var data = await resp.Content.ReadFromJsonAsync<ApiActionResponse>();
            if (!resp.IsSuccessStatusCode) return (false, data?.Error ?? "Failed to sign out all devices.");
            CurrentUser = null;
            SavedLocations = new();
            Notify();
            return (true, null);
        }
        catch (Exception ex)
        {
            return (false, ex.Message);
        }
    }

    public async Task<(bool Ok, string? Error)> ChangePasswordAsync(string currentPassword, string newPassword)
    {
        try
        {
            var resp = await _http.PostAsJsonAsync("/api/auth/password", new { currentPassword, newPassword });
            var data = await resp.Content.ReadFromJsonAsync<ApiActionResponse>();
            if (!resp.IsSuccessStatusCode || data is not { Ok: true })
            {
                return (false, data?.Error ?? "Password change failed.");
            }
            return (true, null);
        }
        catch (Exception ex)
        {
            return (false, ex.Message);
        }
    }

    public async Task<List<GeocodeResult>> SearchPlacesAsync(string query)
    {
        if (string.IsNullOrWhiteSpace(query) || query.Trim().Length < 2) return new();
        try
        {
            var resp = await _http.GetFromJsonAsync<GeocodeResponse>($"/api/geocode?q={Uri.EscapeDataString(query.Trim())}");
            return resp?.Results ?? new();
        }
        catch
        {
            return new();
        }
    }

    public async Task<bool> SaveLocationAsync(string label, string cityName, string? zipCode, double lat, double lon, bool isDefault)
    {
        if (CurrentUser is null) return false;
        var resp = await _http.PostAsJsonAsync("/api/locations", new { label, cityName, zipCode, lat, lon, isDefault });
        if (!resp.IsSuccessStatusCode) return false;
        var data = await resp.Content.ReadFromJsonAsync<LocationsResponse>();
        if (data?.Locations is not null) SavedLocations = data.Locations;
        Notify();
        return true;
    }

    public async Task SetDefaultLocationAsync(string id)
    {
        if (CurrentUser is null) return;
        var resp = await _http.PutAsync($"/api/locations/{id}/default", null);
        if (!resp.IsSuccessStatusCode) return;
        var data = await resp.Content.ReadFromJsonAsync<LocationsResponse>();
        if (data?.Locations is not null) SavedLocations = data.Locations;
        Notify();
    }

    public async Task DeleteLocationAsync(string id)
    {
        if (CurrentUser is null) return;
        var resp = await _http.DeleteAsync($"/api/locations/{id}");
        if (!resp.IsSuccessStatusCode) return;
        var data = await resp.Content.ReadFromJsonAsync<LocationsResponse>();
        if (data?.Locations is not null) SavedLocations = data.Locations;
        Notify();
    }
}
