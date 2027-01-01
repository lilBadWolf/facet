idf_component_register(
    SRCS "main.c" "net.c" "improv.c" "usb.c" "server.c" "report.c" "link.c" "board.c" "dht.c" "tof.c" "radar.c" "gps.c"
    INCLUDE_DIRS "." "../../firmware/common"
    REQUIRES bt json esp_http_client esp_http_server esp_wifi esp_timer nvs_flash esp_driver_gpio esp_driver_uart
             esp_driver_i2c vl53l7cx esp_driver_usb_serial_jtag esp_app_format app_update vfs
    EMBED_TXTFILES "dashboard.html"
)
