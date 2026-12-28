idf_component_register(
    SRCS "main.c" "net.c" "improv.c" "cam.c" "server.c" "rtsp.c"
    INCLUDE_DIRS "." "../../firmware/common"
    REQUIRES bt json esp_http_client esp_http_server esp_wifi esp_timer nvs_flash esp_driver_gpio esp_driver_ledc esp_driver_uart esp_app_format app_update vfs
    EMBED_TXTFILES "dashboard.html"
)
# The camera driver's writes to the sensor go through cam.c, which repeats one that got lost.
target_link_options(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=SCCB_Write16" "-Wl,--wrap=SCCB_Write")
