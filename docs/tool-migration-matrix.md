# 工具迁移矩阵（T5）

由 `python-backend/scripts/dump_tool_migration_matrix.py` 从实际注册表生成，不要手工编辑。

- 注册总数：70；默认可见 32；条件开放 34；仅脚本 1；禁止 3
- 合并工具默认启用：True（开关 `OPENGIS_CONSOLIDATED_TOOLS=0` 可回退拆分模式）

## 合并入口 → 规范化动作

| 合并入口 | action | 规范化旧工具 | 必填字段 | 允许字段 | 测试 ID |
|---|---|---|---|---|---|
| inspect_layer | list | list_layers | - |  | t5.inspect_layer.list |
| inspect_layer | get | get_layer | layer_id | layer_id | t5.inspect_layer.get |
| map_view | get_state | get_map_state | - |  | t5.map_view.get_state |
| map_view | fly_to | fly_to | - | bbox, bearing, duration, lat, lng, pitch, zoom | t5.map_view.fly_to |
| map_view | zoom_to_layer | zoom_to_layer | layer_id | duration, layer_id, padding | t5.map_view.zoom_to_layer |
| style_layer | update | update_layer_style | layer_id | border_color, border_opacity, border_width, color, fill_color, fill_opacity, layer_id, line_color, line_dasharray, line_opacity, line_width, opacity, point_color, point_opacity, point_size, visible | t5.style_layer.update |
| style_layer | label | set_layer_label | layer_id | color, field, font_size, halo_color, halo_width, layer_id, visible | t5.style_layer.label |
| style_layer | filter | set_layer_filter | layer_id | attribute_filter, layer_id | t5.style_layer.filter |
| render_thematic | aggregate | set_point_aggregation | aggregation_mode, layer_id | aggregation_mode, color_range, elevation_scale, field, layer_id, radius_px, size_m, statistic | t5.render_thematic.aggregate |
| render_thematic | scatter | set_scatter_style | layer_id | color, layer_id, radius_px | t5.render_thematic.scatter |
| render_thematic | restore | restore_thematic_style | layer_id | layer_id | t5.render_thematic.restore |
| render_thematic | categorized | set_categorized_style | field, layer_id | categories, colors, field, layer_id, max_categories, other_color | t5.render_thematic.categorized |
| render_thematic | graduated | set_graduated_style | field, layer_id | breaks, classes, field, layer_id, method, palette | t5.render_thematic.graduated |
| raster | add | add_raster | - | band, file_path, max, min, name, opacity, path, ramp, raster_path, render_mode, reverse, stops, stops_unit | t5.raster.add |
| raster | info | get_raster_info | - | layer_id, path | t5.raster.info |
| raster | style | set_raster_style | layer_id | band, layer_id, max, min, mode, opacity, ramp, reverse, stops, stops_unit | t5.raster.style |
| search_files | glob | glob | path, pattern | path, pattern | t5.search_files.glob |
| search_files | grep | grep | include, path, pattern | include, path, pattern | t5.search_files.grep |
| operation | list | list_operations | - | limit, query | t5.operation.list |
| operation | get | get_operation | operation_id | include_code, max_code_chars, operation_id | t5.operation.get |
| operation | validate | validate_operation | operation_id | operation_id, params | t5.operation.validate |
| operation | run | run_operation | operation_id, params | operation_id, params, timeout_seconds | t5.operation.run |

## 全量映射

| 旧名称 | 可见性 | pack | 新入口 | 规范化动作 | 执行宿主 | 读写 | 授权 | 兼容别名 | 测试 ID |
|---|---|---|---|---|---|---|---|---|---|
| restore_thematic_style | conditional | core | render_thematic(action=restore) | render_thematic(action=restore) | python | write | allow:policy:default | legacy alias -> render_thematic(action=restore) | t5.restore-thematic-style |
| set_point_aggregation | conditional | core | render_thematic(action=aggregate) | render_thematic(action=aggregate) | python | write | allow:policy:default | legacy alias -> render_thematic(action=aggregate) | t5.set-point-aggregation |
| set_scatter_style | conditional | core | render_thematic(action=scatter) | render_thematic(action=scatter) | python | write | allow:policy:default | legacy alias -> render_thematic(action=scatter) | t5.set-scatter-style |
| csv_to_geojson | conditional | data | - | csv_to_geojson | python | write | allow:policy:default | python callable kept | t5.csv-to-geojson |
| inspect_dataset | conditional | data | - | inspect_dataset | python | read | allow:policy:default | python callable kept | t5.inspect-dataset |
| query_artifact | conditional | data | - | query_artifact | python | read | allow:policy:default | python callable kept | t5.query-artifact |
| datasource_call | conditional | datasource | - | datasource_call | python | write | allow:policy:default | python callable kept | t5.datasource-call |
| enter_3d_view | conditional | map_3d | - | enter_3d_view | python | write | allow:policy:default | python callable kept | t5.enter-3d-view |
| exit_3d_view | conditional | map_3d | - | exit_3d_view | python | write | allow:policy:default | python callable kept | t5.exit-3d-view |
| set_extrusion_style | conditional | map_3d | - | set_extrusion_style | python | write | allow:policy:default | python callable kept | t5.set-extrusion-style |
| set_map_camera | conditional | map_3d | - | set_map_camera | python | write | allow:policy:default | python callable kept | t5.set-map-camera |
| copy_operation_to_workspace | conditional | operation | - | copy_operation_to_workspace | python | write | allow:policy:default | python callable kept | t5.copy-operation-to-workspace |
| create_operation | conditional | operation | - | create_operation | python | write | allow:policy:default | python callable kept | t5.create-operation |
| edit_operation | conditional | operation | - | edit_operation | python | write | allow:policy:default | python callable kept | t5.edit-operation |
| get_operation | conditional | operation | operation(action=get) | operation(action=get) | python | read | allow:policy:default | legacy alias -> operation(action=get) | t5.get-operation |
| list_operations | conditional | operation | operation(action=list) | operation(action=list) | python | read | allow:policy:default | legacy alias -> operation(action=list) | t5.list-operations |
| promote_script_to_operation | conditional | operation | - | promote_script_to_operation | python | write | allow:policy:default | python callable kept | t5.promote-script-to-operation |
| run_operation | conditional | operation | operation(action=run) | operation(action=run) | python | write | allow:policy:default | legacy alias -> operation(action=run) | t5.run-operation |
| validate_operation | conditional | operation | operation(action=validate) | operation(action=validate) | python | read | allow:policy:default | legacy alias -> operation(action=validate) | t5.validate-operation |
| osm_call | conditional | osm | - | osm_call | python | write | allow:policy:default | python callable kept | t5.osm-call |
| add_raster | conditional | raster | raster(action=add) | raster(action=add) | python | write | allow:policy:default | legacy alias -> raster(action=add) | t5.add-raster |
| get_raster_info | conditional | raster | raster(action=info) | raster(action=info) | python | read | allow:policy:default | legacy alias -> raster(action=info) | t5.get-raster-info |
| set_raster_style | conditional | raster | raster(action=style) | raster(action=style) | python | write | allow:policy:default | legacy alias -> raster(action=style) | t5.set-raster-style |
| highlight_features | conditional | style | - | highlight_features | python | write | allow:policy:default | python callable kept | t5.highlight-features |
| set_categorized_style | conditional | style | render_thematic(action=categorized) | render_thematic(action=categorized) | python | write | allow:policy:default | legacy alias -> render_thematic(action=categorized) | t5.set-categorized-style |
| set_graduated_style | conditional | style | render_thematic(action=graduated) | render_thematic(action=graduated) | python | write | allow:policy:default | legacy alias -> render_thematic(action=graduated) | t5.set-graduated-style |
| set_layer_filter | conditional | style | style_layer(action=filter) | style_layer(action=filter) | python | write | allow:policy:default | legacy alias -> style_layer(action=filter) | t5.set-layer-filter |
| set_layer_label | conditional | style | style_layer(action=label) | style_layer(action=label) | pi-native-map | write | allow:policy:default | legacy alias -> style_layer(action=label) | t5.set-layer-label |
| set_layer_order | conditional | style | - | set_layer_order | pi-native-map | write | allow:policy:default | python callable kept | t5.set-layer-order |
| set_layer_visual_variables | conditional | style | - | set_layer_visual_variables | python | write | allow:policy:default | python callable kept | t5.set-layer-visual-variables |
| update_layer_style | conditional | style | style_layer(action=update) | style_layer(action=update) | pi-native-map | write | allow:policy:default | legacy alias -> style_layer(action=update) | t5.update-layer-style |
| update_legend_spec | conditional | style | - | update_legend_spec | python | write | allow:policy:default | python callable kept | t5.update-legend-spec |
| webfetch | conditional | web | - | webfetch | python | write | allow:policy:default | python callable kept | t5.webfetch |
| websearch | conditional | web | - | websearch | python | write | allow:policy:default | python callable kept | t5.websearch |
| list_scripts | default_visible | code | - | list_scripts | python | read | allow:policy:default | python callable kept | t5.list-scripts |
| read_script | default_visible | code | - | read_script | python | read | allow:policy:default | python callable kept | t5.read-script |
| copy_file | default_visible | file | - | copy_file | python | write | allow:policy:default | python callable kept | t5.copy-file |
| create_directory | default_visible | file | - | create_directory | python | write | allow:policy:default | python callable kept | t5.create-directory |
| delete_file | default_visible | file | - | delete_file | python | write | ask:tool:delete_file | python callable kept | t5.delete-file |
| edit_file | default_visible | file | - | edit_file | python | write | allow:policy:default | python callable kept | t5.edit-file |
| file_exists | default_visible | file | - | file_exists | python | read | allow:policy:default | python callable kept | t5.file-exists |
| glob | default_visible | file | search_files(action=glob) | search_files(action=glob) | python | read | allow:policy:default | legacy alias -> search_files(action=glob) | t5.glob |
| grep | default_visible | file | search_files(action=grep) | search_files(action=grep) | python | read | allow:policy:default | legacy alias -> search_files(action=grep) | t5.grep |
| list_directory | default_visible | file | - | list_directory | python | read | allow:policy:default | python callable kept | t5.list-directory |
| move_file | default_visible | file | - | move_file | python | write | allow:policy:default | python callable kept | t5.move-file |
| read_file | default_visible | file | - | read_file | python | read | allow:policy:default | python callable kept | t5.read-file |
| search_files | default_visible | file | (new) search_files | search_files | python | write | allow:policy:default | n/a | t5.search-files |
| write_file | default_visible | file | - | write_file | python | write | allow:policy:default | python callable kept | t5.write-file |
| add_layer | default_visible | map | - | add_layer | python | write | allow:policy:default | python callable kept | t5.add-layer |
| fly_to | default_visible | map | map_view(action=fly_to) | map_view(action=fly_to) | python | write | allow:policy:default | legacy alias -> map_view(action=fly_to) | t5.fly-to |
| get_layer | default_visible | map | inspect_layer(action=get) | inspect_layer(action=get) | pi-native-map | read | allow:policy:default | legacy alias -> inspect_layer(action=get) | t5.get-layer |
| get_map_state | default_visible | map | map_view(action=get_state) | map_view(action=get_state) | pi-native-map | read | allow:policy:default | legacy alias -> map_view(action=get_state) | t5.get-map-state |
| inspect_layer | default_visible | map | (new) inspect_layer | inspect_layer | python | read | allow:policy:default | n/a | t5.inspect-layer |
| list_layers | default_visible | map | inspect_layer(action=list) | inspect_layer(action=list) | pi-native-map | read | allow:policy:default | legacy alias -> inspect_layer(action=list) | t5.list-layers |
| map_capture | default_visible | map | - | map_capture | python | write | allow:policy:default | python callable kept | t5.map-capture |
| map_compose | default_visible | map | - | map_compose | python | write | allow:policy:default | python callable kept | t5.map-compose |
| map_view | default_visible | map | (new) map_view | map_view | python | read | allow:policy:default | n/a | t5.map-view |
| query_features | default_visible | map | - | query_features | pi-native-map | read | allow:policy:default | python callable kept | t5.query-features |
| remove_layer | default_visible | map | - | remove_layer | pi-native-map | write | allow:policy:default | python callable kept | t5.remove-layer |
| set_basemap_visibility | default_visible | map | - | set_basemap_visibility | pi-native-map | write | allow:policy:default | python callable kept | t5.set-basemap-visibility |
| zoom_to_layer | default_visible | map | map_view(action=zoom_to_layer) | map_view(action=zoom_to_layer) | pi-native-map | write | allow:policy:default | legacy alias -> map_view(action=zoom_to_layer) | t5.zoom-to-layer |
| operation | default_visible | operation | (new) operation | operation | python | write | allow:policy:default | n/a | t5.operation |
| raster | default_visible | raster | (new) raster | raster | python | write | allow:policy:default | n/a | t5.raster |
| update_user_instructions | default_visible | skill | - | update_user_instructions | python | write | allow:policy:default | python callable kept | t5.update-user-instructions |
| render_thematic | default_visible | style | (new) render_thematic | render_thematic | python | write | allow:policy:default | n/a | t5.render-thematic |
| style_layer | default_visible | style | (new) style_layer | style_layer | python | write | allow:policy:default | n/a | t5.style-layer |
| debug_agent_context | forbidden | debug | - | debug_agent_context | python | write | allow:policy:default | python callable kept | t5.debug-agent-context |
| set_basemap | forbidden | manual_ui | - | set_basemap | python | write | allow:policy:default | python callable kept | t5.set-basemap |
| bash | forbidden | system | - | bash | python | write | allow:tool:bash | python callable kept | t5.bash |
| save_plot | script_only | core | - | save_plot | python | write | allow:policy:default | python callable kept | t5.save-plot |

## 回归测试约定

- 每个合并 action 都在 `tests/test_consolidated_tools.py` 有到规范化入口的契约测试。
- 写动作拒绝测试：用 `PermissionRuntime` 对规范化动作名施加 DENY，外层合并名不得绕过。
- 原版/候选 schema 体积对比由该脚本的 `schema_stats` 输出记录（见交付报告）。
