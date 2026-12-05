namespace WaZWeather.Services;

public class WeatherData
{
    public double CurrentTemp { get; set; } = 72.5;
    public string Condition { get; set; } = "Partly Cloudy";
    public double Humidity { get; set; } = 64;
    public double WindSpeed { get; set; } = 12.4;
    public string WindDirection { get; set; } = "SSW";
    public double RainTodayInches { get; set; } = 0.42;
    public double RiverStageFeet { get; set; } = 8.15;
    public string RiverStatus { get; set; } = "Normal Stage";
}

public class WeatherService
{
    public WeatherData GetCurrentData() => new();
}
